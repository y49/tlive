import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { PermissionRouter, OrcaSubmit, OrcaHandback, OrcaAction } from '../daemon/permission-router.js';
import { maskSecrets } from '../permission/approval-renderer.js';
import { type HistoryRow, localOrca, receiptState, replyText } from './runtime.js';

type Session = { key: string; cwd: string; sessionId: string; vendor: 'codex' | 'antigravity' };
type Option = { id: string; label: string; intent?: string; description?: string; preview?: string };
type Question = { id?: string; question: string; multiSelect?: boolean; options: Option[] };
type NativeAnswer = { questionId: string; optionIds: string[] };
type NativeItem = { revision: number; agentId?: string; body: Prompt };
type ShownItem = NativeItem & {
  handback?: OrcaHandback;
  finish?: (label?: string) => void;
  missing?: number;
};
type Prompt = Question & {
  kind: 'approval' | 'question'; personOnly?: boolean; subject?: unknown; title: string;
  description?: string; decisionReason?: string; blockedPath?: string; detail?: string; toolName?: string;
  resolution: { state: string; selectedOptionId?: string; answers?: NativeAnswer[] }; questions?: Question[];
};
type Choice = { optionId: string } | { answers: NativeAnswer[] };
type Card = { toolName: string; input: object; stopOptionId?: string; choose: (action: OrcaAction, input?: unknown) => Choice | null };

function usable(text: unknown): text is string {
  return typeof text === 'string' && !!text.trim() && text.length <= 3000 &&
    !/[\0\r\u202a-\u202e\u2066-\u2069]|…|\[truncated\]/i.test(text) && maskSecrets(text) === text;
}

function validQuestions(questions: Question[]): boolean {
  if (!questions.length || questions.length > 4 || new Set(questions.map(q => q.question)).size !== questions.length) return false;
  for (const q of questions) {
    if (!usable(q.question) || q.question === '__proto__' ||
        !Array.isArray(q.options) || q.options.length < 2 || q.options.length > 16 ||
        q.options.some(o => !o.id || !usable(o.label) || o.preview || (q.multiSelect && o.label.includes(', ')) ||
          (o.description && !usable(o.description))) ||
        new Set(q.options.map(o => o.label)).size !== q.options.length ||
        new Set(q.options.map(o => o.id)).size !== q.options.length) return false;
  }
  return true;
}

type CallLedger = { calls: Set<string>; blockedAt?: number };

// Codex 的非阻塞提问位于助手消息中。仅处理最新一条完整的根会话提问，
// 不从展示文字猜选项。多次提问交叠时留在 Orca，以免一个答复同时结算未展示的问题。
function asyncQuestion(rows: HistoryRow[], ledger?: CallLedger) {
  const questions: Question[] = [];
  const pending = [];
  let incomplete = false;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.agentId || row.body.kind !== 'message') continue;
    if (row.body.role === 'user') {
      if (ledger?.blockedAt !== undefined && row.sequence > ledger.blockedAt) delete ledger.blockedAt;
      break;
    }
    if (row.body.role !== 'assistant') continue;
    if (row.recovered || row.shortened) incomplete = true;
    for (const block of row.body.blocks ?? []) {
      if (block.type !== 'tool-call' || block.name !== 'request_user_input_async') continue;
      pending.push({ row, block, key: JSON.stringify([row.itemId, block.callId]) });
    }
  }
  if (incomplete || pending.length !== 1 || ledger?.blockedAt !== undefined) {
    // 撤卡后，即使又出现新题，也要等主会话用户消息划清前后两次提问的边界。
    if (ledger) for (const { key, row } of pending) {
      ledger.calls.add(key);
      if (Number.isSafeInteger(row.sequence)) ledger.blockedAt = Math.max(ledger.blockedAt ?? 0, row.sequence);
    }
    return;
  }
  const { row, block, key } = pending[0];
  const batch = block.input?.questions;
  if (!block.callId || !row.itemId || !Number.isSafeInteger(row.revision) || row.revision < 1 ||
      !Number.isSafeInteger(row.sequence) || row.sequence < 0 ||
      !Array.isArray(batch) || !batch.length || batch.length > 4) return;
  for (const q of batch) {
    if (!Array.isArray(q?.options) || q.options.length > 16 ||
        q.options.some(label => !usable(label) || /\n/.test(label) || label.trim() !== label)) return;
    questions.push({ question: q.title, options: q.options.map((label, index) => ({ id: String(index), label })) });
  }
  if (!validQuestions(questions)) return;
  return { itemId: row.itemId, revision: row.revision, key, sequence: row.sequence, questions };
}

type AsyncQuestion = NonNullable<ReturnType<typeof asyncQuestion>>;

function quotedAnswer({ questions }: AsyncQuestion, input: unknown): string | undefined {
  const answers = (input as { answers?: Record<string, string> })?.answers;
  if (!answers) return;
  const parts: string[] = [];
  for (const q of questions) {
    const answer = answers[q.question];
    if (!q.options.some(o => o.label === answer)) return;
    parts.push('> ' + q.question.replace(/\n+/g, ' ') + '\n\n' + answer);
  }
  return parts.join('\n\n');
}

// 只认原题后的首条主会话用户消息。用同一编码器回验完整引用，不转发自由文本。
function localReply(rows: HistoryRow[], ask: AsyncQuestion) {
  const source = rows.findIndex(row => row.itemId === ask.itemId);
  if (source < 0) return;
  const index = rows.findIndex((row, i) => i > source && !row.agentId &&
    row.body.kind === 'message' && row.body.role === 'user');
  if (!isDeepStrictEqual(asyncQuestion(index < 0 ? rows : rows.slice(0, index)), ask)) return;
  if (index < 0) return null;
  const row = rows[index];
  const text = replyText(row);
  if (!text || !row.itemId.startsWith('orca:')) return;
  const id = row.itemId.slice('orca:'.length);
  const parts = text.split('\n\n');
  if (!id || parts.length !== ask.questions.length * 2) return;
  const answers = Object.fromEntries(ask.questions.map((q, i) => [q.question, parts[2 * i + 1]]));
  if (quotedAnswer(ask, { answers }) === text) return { id, answers };
}

function choices(body: Prompt): Card | undefined {
  const questions = body.questions ?? [body];
  if (!validQuestions(questions) || (!body.questions && body.multiSelect) ||
      (body.questions && (questions.some(q => !q.id) || new Set(questions.map(q => q.id)).size !== questions.length))) return;
  return {
    toolName: 'AskUserQuestion',
    input: { questions: questions.map(q => ({ question: q.question, multiSelect: q.multiSelect,
      options: q.options.map(({ label, description }) => ({ label, description })) })) },
    choose(action, input) {
      const answers = (input as {answers?: Record<string,string>})?.answers;
      if (action !== 'allow' || !answers) return null;
      const result = [];
      for (const q of questions) {
        const text = answers[q.question];
        if (typeof text !== 'string') return null;
        const ids = (q.multiSelect ? text.split(', ') : [text]).map(label => q.options.find(o => o.label === label)?.id);
        if (ids.some(id => !id) || new Set(ids).size !== ids.length) return null;
        if (!body.questions) return { optionId: ids[0]! };
        result.push({ questionId: q.id!, optionIds: ids as string[] });
      }
      return { answers: result };
    },
  };
}

// 只转发完整的原生选项，不从按钮文字猜授权，不把持久权限、计划或登录操作降格为一次批准。
function present(body: Prompt, cwd: string, codex: boolean): Card | undefined {
  if (body?.resolution?.state !== 'pending' || body.personOnly || body.subject) return;
  if (body.kind === 'question') return choices(body);
  if (body.kind !== 'approval' || !Array.isArray(body.options)) return;
  if (body.options.some(o => !o || typeof o.id !== 'string' || !o.id) ||
      new Set(body.options.map(o => o.id)).size !== body.options.length) return;
  // Codex Ask 的 cancel 会中断本轮。仅接受核实过的命令审批，不能把普通拒绝映射为停止。
  const stopOptionId = codex && body.title === 'Run a command?' && isDeepStrictEqual(body.options, [
    { id: 'accept', label: 'Allow', intent: 'allow_once' }, { id: 'cancel', label: 'Stop' },
  ]) ? 'cancel' : undefined;
  const once = body.options.filter(o => o.intent === 'allow_once');
  const no = body.options.filter(o => o.intent === 'reject_once');
  if (once.length !== 1 || (!stopOptionId && no.length !== 1)) return;
  const detail = [body.title, body.toolName, body.description, body.decisionReason, body.blockedPath, body.detail]
    .filter(x => x != null).join('\n');
  if (!usable(body.title) || !usable(detail) || !usable(cwd) || /[\n`]/.test(cwd) || !cwd.startsWith('/')) return;
  if (!body.detail?.trim() && !/^\/[\w./-]+\s+\S/.test(body.title)) return;
  return { toolName: 'Orca', input: { detail, cwd }, stopOptionId, choose(action) {
    const optionId = action === 'allow' ? once[0].id : action === 'stop' ? stopOptionId : no[0]?.id;
    return optionId ? { optionId } : null;
  } };
}

function sameResolvedPrompt(original: NativeItem, settled: NativeItem) {
  const { body, revision } = settled;
  return body?.resolution?.state === 'resolved' && Number.isSafeInteger(revision) &&
    revision > original.revision && original.agentId === settled.agentId &&
    isDeepStrictEqual({ ...original.body, resolution: body.resolution }, body);
}

// 仅回填发卡时已展示的选项。原生分组题的 selectedOptionId 是宿主内部编码，
// 按结构化 answers 逐题核对，不解析编码，也不把本地的自由输入带到 IM。
function localQuestionAnswers(original: NativeItem, settled: NativeItem) {
  const { body } = settled;
  if (original.body.kind !== 'question' || !sameResolvedPrompt(original, settled)) return;
  const { questions } = original.body;
  const { answers, selectedOptionId } = body.resolution;
  if (!questions) {
    if (answers !== undefined) return;
    const option = original.body.options.find(o => o.id === selectedOptionId);
    if (option) return { [original.body.question]: option.label };
    return;
  }
  if (!Array.isArray(answers) || answers.length !== questions.length) return;
  const labels: Record<string, string> = {};
  for (const q of questions) {
    const answer = answers.find(a => a?.questionId === q.id);
    const ids = answer?.optionIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > (q.multiSelect ? q.options.length : 1) ||
        new Set(ids).size !== ids.length || !isDeepStrictEqual(answer, { questionId: q.id, optionIds: ids })) return;
    const selected = ids.map(id => q.options.find(o => o.id === id)?.label);
    if (selected.some(label => !label)) return;
    labels[q.question] = selected.join(', ');
  }
  return labels;
}

function localOutcome(body?: Prompt): string | undefined {
  if (body?.resolution?.state !== 'resolved') return;
  if (body.kind === 'question') return 'Answered in Orca';
  const selected = body.options?.filter(o => o.id === body.resolution.selectedOptionId);
  if (!body.resolution.selectedOptionId || selected?.length !== 1) return;
  const intent = selected[0].intent;
  if (intent === 'allow_once' || intent === 'allow_always') return 'Allowed in Orca';
  if (intent === 'reject_once' || intent === 'reject_always') return 'Denied in Orca';
}

export function orcaApprovals(profile: string, router: PermissionRouter, mode: () => string, timeoutSec: number,
                              warn: (reason: string) => void) {
  const watchers = new Map<string, { id: string; stop: () => void; resume: () => void; interrupt: () => boolean; endTurn: () => string | undefined }>();

  // 空闲停轮询后仍需识别同一宿主会话的旧项。仅保留 ID，换会话或显式关闭时释放。
  const seen = new Map<string, CallLedger & { identity: string; prompts: Set<string> }>();

  function watch(session: Session, id: string) {
    if (!/^[a-zA-Z0-9_-]{8,128}$/.test(id) || !session.sessionId) {
      watchers.get(session.key)?.stop();
      warn('missing-session-identity');
      return;
    }
    const { key } = session;
    const current = watchers.get(key);
    if (current?.id === id) return current.resume();
    // 同一个 Orca 窗口更换底层会话时撤销旧映射。
    for (const [k, w] of watchers) if (k === key || w.id === id) w.stop();
    let ended = false;
    let turnEnd: 'stop' | 'interrupt' | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    type Tracked = ShownItem & { finishAnswers?: (answers?: Record<string, string>) => void };
    const shown = new Map<string, Tracked>();
    let asyncAsk: AsyncQuestion | undefined;
    let answered = false;
    const enabled = () => !ended && ['full', 'all'].includes(mode());
    // 撤权先于回读。即使原项重新出现在待办中，也只读到同一项的最终结果或超时。
    function revoke(itemId: string, item: Tracked) {
      if (item.missing !== undefined) return;
      item.missing = 0;
      router.cancel({ key, nativeItemId: itemId, settleOrcaCommands: true,
        readOrcaAnswers: () => new Promise(resolve => { item.finishAnswers = resolve; }) });
    }
    function retire(itemId: string, settled?: NativeItem, outcomeLabel?: string) {
      const original = shown.get(itemId);
      shown.delete(itemId);
      if (original) {
        const verified = settled && enabled() && (!original.agentId || mode() === 'all') && sameResolvedPrompt(original, settled);
        if (verified) {
          outcomeLabel = original.handback?.stopOptionId && settled.body.resolution.selectedOptionId === original.handback.stopOptionId
            ? 'Turn stopped in Orca' : localOutcome(settled.body);
        }
        original.finish?.(verified ? outcomeLabel : undefined);
        original.finishAnswers?.(verified ? localQuestionAnswers(original, settled) : undefined);
        if (original.missing !== undefined || original.handback?.active) return;
      }
      router.cancel({ key, nativeItemId: itemId, outcomeLabel });
    }
    const stop = () => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      watchers.delete(key);
      for (const itemId of shown.keys()) retire(itemId, undefined, 'Sync ended · Check Orca');
      if (asyncAsk) retire(asyncAsk.itemId, undefined, 'Sync ended · Check Orca');
    };
    watchers.set(key, {
      id, stop,
      resume() { turnEnd = undefined; },
      interrupt() {
        // 只给已展示的 Codex 命令保留有限次回读。普通审批和异步题随中断关闭。
        if (![...shown.values()].some(item => item.handback?.stopOptionId)) return false;
        turnEnd = 'interrupt';
        for (const [itemId, item] of shown) {
          if (item.handback?.stopOptionId) revoke(itemId, item);
          else retire(itemId);
        }
        if (asyncAsk) {
          retire(asyncAsk.itemId);
          asyncAsk = undefined;
        }
        return true;
      },
      endTurn() {
        turnEnd = 'stop';
        for (const [itemId, item] of shown) revoke(itemId, item);
        if (session.vendor === 'antigravity' && !shown.size) stop();
        return asyncAsk?.itemId;
      },
    });
    async function observe() {
      if (!enabled()) return stop();
      const host = await localOrca(profile);
      let epoch: string | undefined, fence: number | undefined, providerId: string | undefined;
      let ledger = seen.get(key);
      let idle = 0;
      const codex = session.vendor === 'codex';
      type Page = Awaited<ReturnType<typeof host.history>>;
      const readTail = () => host.history(id, codex ? 24 : 1);
      const sameSession = (page: Page) => page.epoch === epoch && page.fence === fence && page.providerId === providerId;
      let checked: { ask: AsyncQuestion; version: number } | undefined;

      // 只追溯已发卡的原题，或检查新题与上次冲突之间是否已有用户答复。
      async function questionHistory(tail: Page, ask = asyncAsk) {
        const boundary = ask?.sequence ?? ledger?.blockedAt;
        if (boundary === undefined || !sameSession(tail)) return tail;
        if (ask && tail.items.some(row => row.itemId === ask.itemId)) return tail;
        if (!ask && !tail.items.some(row => !row.agentId && row.sequence > boundary &&
            row.body.role === 'assistant' && row.body.blocks?.some(b => b.name === 'request_user_input_async'))) return tail;
        // 仅复用同一题已核对过的无冲突区间，不缓存正文。每次仍回读原题以检查修改和删除。
        if (ask && checked?.ask === ask && checked.version === tail.version) {
          const original = await host.item(id, ask.itemId);
          if (original) tail.items.unshift(original);
          return tail;
        }
        let cursor = tail.before;
        while (enabled() && cursor && cursor.sequence > boundary) {
          const page = await host.history(id, 48, cursor);
          if (!sameSession(page)) throw Error('orca-history-session');
          // 旧页仅保留对话和回执，避免在内存中累积工具输出。等待状态仍以最新页为准。
          tail.items.unshift(...page.items.filter(row => row.sequence >= boundary && row.body.kind === 'message'));
          tail.submissions.push(...page.submissions);
          cursor = page.before;
        }
        return tail;
      }

      // Orca 可能先入队、再写消息、最后确认提交。null 表示仍可等待，undefined 表示无法确认。
      async function readFinal<T>(ask: AsyncQuestion, first: Page | undefined, check: (page: Page) => T | null | undefined) {
        let result = first ? check(first) : null;
        for (const ms of [100, 200, 400, 800]) {
          if (result !== null) break;
          await delay(ms);
          if (!enabled()) return;
          const page = await questionHistory(await readTail(), ask);
          if (!enabled() || page.epoch !== epoch || page.fence !== fence || page.providerId !== session.sessionId) return;
          result = check(page);
        }
        return result ?? undefined;
      }

      function readLocalAnswers(ask: AsyncQuestion, page: Page) {
        let original: ReturnType<typeof localReply>;
        return readFinal(ask, page, snapshot => {
          const reply = localReply(snapshot.items, ask);
          // 首次看到完整答复就固定 ID 和选项，不能用后续替换消息的回执结算。
          if (original && !isDeepStrictEqual(original, reply)) return;
          if (!reply) return reply;
          original = reply;
          const state = receiptState(snapshot.submissions, reply.id, snapshot.fence);
          return state === 'accepted' ? reply.answers : state === 'pending' ? null : undefined;
        });
      }

      async function syncQuestion(page: Page, ledger: CallLedger) {
        // 普通审批和阻塞题仍由 actionablePromptIds 驱动。原生 Skip 不会追加消息，
        // 需同时核对宿主的 waiting 状态，不能单凭历史重新激活旧题。
        const question = asyncQuestion(page.items, ledger);
        const candidate = page.version !== undefined && !page.active.length && !page.queued && page.providerId === session.sessionId
          ? question : undefined;
        const next = candidate && await host.waiting(id) ? candidate : undefined;
        if (!enabled() || turnEnd === 'interrupt') return;
        if (isDeepStrictEqual(next, asyncAsk)) {
          if (asyncAsk && page.version !== undefined) checked = { ask: asyncAsk, version: page.version };
          return;
        }
        // 助手可能继续更新同一条消息。仅当原题及选项完全一致时，沿用原卡和提交闭包。
        if (next && asyncAsk && next.revision > asyncAsk.revision &&
            isDeepStrictEqual({ ...asyncAsk, revision: next.revision }, next)) {
          asyncAsk.revision = next.revision;
          return;
        }
        if (asyncAsk) {
          const previous = asyncAsk;
          router.cancel({ key, nativeItemId: previous.itemId, readOrcaAnswers: () => readLocalAnswers(previous, page) });
        }
        asyncAsk = undefined;
        checked = undefined;
        answered = false;
        if (!next) return;
        // 版本刷新和 waiting 抖动不构成新提问。展示时即占用，覆盖提交中、交还与回执未知。
        if (ledger.calls.has(next.key)) return;
        ledger.calls.add(next.key);
        asyncAsk = next;
        const submit: OrcaSubmit = async (action, input) => {
          const revision = next.revision;
          const text = action === 'allow' && quotedAnswer(next, input);
          if (!text || fence === undefined) return 'local';
          // 消息接口没有题目版本条件。发送前再查等待状态和最新消息，不重试未知结果。
          for (let attempt = 0; ; attempt++) {
            const current = await questionHistory(await readTail(), next);
            const waiting = await host.waiting(id);
            if (!enabled() || !sameSession(current) || current.providerId !== session.sessionId || next.revision !== revision) return 'stale';
            if (!waiting || asyncAsk !== next || current.active.length || current.queued ||
                !isDeepStrictEqual(asyncQuestion(current.items, ledger), next)) {
              const localAnswers = await readLocalAnswers(next, current);
              return localAnswers ? { localAnswers } : 'stale';
            }
            // waiting 属于会话，可能在等待另一题。翻页后核对最新版本和队列，只允许重读一次。
            const latest = await host.history(id);
            if (!enabled() || !sameSession(latest) || asyncAsk !== next || next.revision !== revision) return 'stale';
            if (current.version === undefined || latest.version === undefined) return 'local';
            if (current.version === latest.version && !latest.active.length && !latest.queued) break;
            if (attempt > 0) return 'local';
          }
          const sent = await host.answerMessage(id, fence, text);
          if (sent.state !== 'pending') return sent.state === 'accepted' ? 'accepted' : 'unknown';
          const accepted = await readFinal(next, undefined, snapshot => {
            const state = receiptState(snapshot.submissions, sent.id, snapshot.fence, { items: snapshot.items, text });
            return state === 'pending' ? null : state === 'accepted';
          });
          return accepted ? 'accepted' : 'unknown';
        };
        void router.requestPermission({ ...session, toolName: 'AskUserQuestion', input: { questions: next.questions },
          nativeItemId: next.itemId, orcaSubmit: submit, graceSec: 0, timeoutSec })
          .catch(() => warn('card-failed'))
          .finally(() => { if (asyncAsk === next) answered = true; });
      }
      async function poll() {
        if (!enabled()) return stop();
        const page = await readTail();
        if (ended) return;
        epoch ??= page.epoch;
        fence ??= page.fence;
        // Codex 用线程 ID，ACP 的会话 ID 与 hook 的 conversationId 不保证同名。
        providerId ??= page.providerId;
        if (!sameSession(page) || (codex && providerId && providerId !== session.sessionId)) return stop();
        const identity = JSON.stringify([id, epoch, fence, providerId]);
        if (ledger?.identity !== identity) {
          ledger = { identity, prompts: new Set(), calls: new Set() };
          seen.set(key, ledger);
        }
        const live = new Set(turnEnd ? [] : page.active);
        for (const [itemId, original] of shown) {
          if (live.has(itemId) && original.missing === undefined) continue;
          live.delete(itemId);
          revoke(itemId, original);
          const settled = await host.item(id, itemId).catch(() => null);
          if (ended) return;
          if (!settled || settled.body?.resolution?.state === 'pending') {
            original.missing = (original.missing ?? 0) + 1;
            if (original.missing <= 2) continue;
          }
          // item 接口没有会话版本，任何本地结论都要在读取后复核会话。
          if (settled?.body?.resolution?.state === 'resolved') {
            const current = await readTail();
            if (!enabled() || !sameSession(current)) return stop();
          }
          retire(itemId, settled);
        }
        for (const itemId of live) {
          if (typeof itemId !== 'string' || !itemId) continue;
          if (!shown.has(itemId) && ledger.prompts.has(itemId)) continue;
          const item = await host.item(id, itemId);
          if (!enabled()) return stop();
          if (turnEnd) break;
          const previous = shown.get(itemId);
          // 交还后即使宿主刷新待审批版本，也不能为同一项恢复远端操作权。
          if (previous?.handback?.active || (item && previous?.revision === item.revision)) continue;
          if (previous) {
            revoke(itemId, previous);
            continue;
          }
          if (!item || !Number.isSafeInteger(item.revision) || item.revision < 1 || (item.agentId && mode() !== 'all')) continue;
          const body: Prompt = item.body;
          const card = present(body, session.cwd, codex && !item.agentId && providerId === session.sessionId);
          if (!card) continue;
          const expectedRevision = item.revision;
          const tracked: Tracked = { revision: expectedRevision, agentId: item.agentId, body };
          if (body.kind === 'approval') {
            const outcome = new Promise<string | undefined>(resolve => { tracked.finish = resolve; });
            tracked.handback = { active: false, outcome, stopOptionId: card.stopOptionId };
          }
          ledger.prompts.add(itemId);
          shown.set(itemId, tracked);
          const submit: OrcaSubmit = async (action, input) => {
            const choice = card.choose(action, input);
            if (!choice) return 'local';
            const current = await host.history(id);
            if (!enabled() || !sameSession(current) || (item.agentId && mode() !== 'all')) return 'unknown';
            if (!current.active.includes(itemId) || turnEnd || tracked.missing !== undefined || shown.get(itemId) !== tracked) {
              if (shown.get(itemId) === tracked) revoke(itemId, tracked);
              return 'stale';
            }
            const { receipt, stale } = await host.respond(id, current.fence, body.kind, { itemId, expectedRevision, ...choice });
            // 本地可能在预查后抢先完成。仅明确过期的审批复用原项回读，缺少可信结果仍标为未确认。
            if (stale && tracked.handback) {
              if (shown.get(itemId) === tracked) revoke(itemId, tracked);
              return await tracked.handback.outcome ? 'stale' : 'unknown';
            }
            if (receipt?.itemId !== itemId || !Number.isSafeInteger(receipt.revision) || receipt.revision <= expectedRevision ||
                receipt.resolution?.state !== 'resolved') return 'unknown';
            if ('optionId' in choice ? receipt.resolution.selectedOptionId !== choice.optionId
              : !isDeepStrictEqual(receipt.resolution.answers, choice.answers)) return 'unknown';
            return 'accepted';
          };
          void router.requestPermission({ ...session, toolName: card.toolName, input: card.input,
            nativeItemId: itemId, orcaSubmit: submit, orcaHandback: tracked.handback, graceSec: 0, timeoutSec }).catch(() => warn('card-failed'));
        }
        if (turnEnd === 'interrupt') {
          if (!shown.size) return stop();
        } else if (codex) {
          // 空闲恢复时先按会话身份取回冲突记录，再检查用户回复是否已移出尾页。
          const history = await questionHistory(page);
          if (!enabled()) return stop();
          await syncQuestion(history, ledger);
        }
        idle = (turnEnd || page.working === false) && !live.size && (!asyncAsk || answered) ? idle + 1 : 0;
        if (idle >= 4 || ended) return stop();
        timer = setTimeout(() => void poll().catch(failed), live.size ? 500 : 1000).unref();
      }
      await poll();
    }
    function failed() {
      if (!ended) { warn('host-unavailable'); stop(); }
    }
    void observe().catch(failed);
  }
  return {
    watch,
    interrupt(key: string) { return watchers.get(key)?.interrupt(); },
    endTurn(key: string) { return watchers.get(key)?.endTurn(); },
    stop(key: string) { watchers.get(key)?.stop(); seen.delete(key); },
    close() { for (const w of watchers.values()) w.stop(); seen.clear(); },
  };
}
