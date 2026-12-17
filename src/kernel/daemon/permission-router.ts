// src/kernel/daemon/permission-router.ts
import { randomUUID } from 'node:crypto';
import type { HookVendor } from '../hook/normalizer.js';
import { extractAskAnswer, type AskBatch } from '../permission/ask-renderer.js';

/** Everything an AskUserQuestion card needs, carried as one unit: the whole
 *  parsed batch (a call can hold several questions) plus the raw tool input,
 *  which the answer is built by spreading. */
export interface AskContext { batch: AskBatch; input: unknown }

export type OrcaAction = 'allow' | 'deny' | 'stop';

/** 'local' = 用户在本地终端答的;IPC 层映射成 'defer'(shim 输出 pass-through {})—— 绝不 auto-allow。
 *  'handback' = 用户在卡上点了 "Answer at the terminal instead":同样映射成
 *           'defer',让 CC 当场把框建到终端里。与 'defer' 分开只为一件事——
 *           卡不能撒谎:超时是 "Timed out",这个是 "Handed back to the terminal"。
 *  'gone'  = 调用方(shim)在等待中异常死亡(会话被 Ctrl+C / 终端关闭)。终态,
 *           **不产生任何 wire 输出**(shim 已死,本就送不出去),仅用于把卡
 *           改写成 "Session ended" —— 卡必须说真话。 */
export type Decision = OrcaAction | 'defer' | 'local' | 'gone' | 'handback';
export interface PermChat { channel: string; chatId: string }

export interface PermissionRouterDeps {
  configuredChats: () => PermChat[];
  /** `ask` (present only for an AskUserQuestion card) drives the remote
   *  card's option buttons instead of the usual Allow/Deny. multiSelect
   *  (Task 10) additionally selects the checkbox/Submit(N)/Skip layout over
   *  the single-pick numbered buttons — both are opaque booleans/arrays to
   *  this vendor-neutral layer, it never inspects toolName itself. */
  sendToChat: (target: PermChat, card: { title: string; body: string; requestId: string; toolName: string; cwd: string; ask?: AskContext; agentId?: string; syncOnly?: boolean }) => Promise<void>;
  /** `key` — the session's registry identity (see requestPermission's `key` opt), NOT the real cwd.
   *  Mutes the IM card ONLY (desktop toast / dashboard stay live) — it no longer
   *  defers the whole approval on its own (see requestPermission). */
  isMuted: (key: string) => boolean;
  /** True when at least one dashboard client is connected on /ws/events —
   *  a card can be answered from the web even with zero IM chats. */
  hasWebClients: () => boolean;
  /** True when a dashboard exists to answer a card from, without IM. Lets a
   *  muted-IM approval still be answered locally instead of deferring to the
   *  terminal. */
  hasLocalAnswerPath: () => boolean;
  /** Vendor-neutral policy: allow (auto) vs ask (send card). Never auto-denies. */
  policyDecide: (req: { toolName: string; input: unknown; permissionMode?: string }) => { decision: 'allow' | 'ask'; reason?: string };
  /** Render the approval card body from the normalized request. `ask` is the
   *  AskUserQuestion branch's extra — absent for every other tool. It carries
   *  the WHOLE parsed batch plus the raw tool input, because a batch can hold
   *  several questions and the answer must be built by spreading the original
   *  input (see ask-renderer); passing a flattened single question here is
   *  what silently dropped questions 2..N. */
  renderCard: (req: { toolName: string; input: unknown; reviewCwd?: string }) => { title: string; body: string; ask?: AskContext; incomplete?: boolean };
  /** Fired when a card is created & sent (session enters waiting-approval).
   *  `key` and `cwd` are carried as two separate, explicit fields — never
   *  collapse them back into one. `key` is the session's registry identity
   *  (matches requestPermission's `key` opt); `cwd` is the real working
   *  directory, threaded through only for the registry's display field
   *  (label = basename(cwd)). Conflating them here is exactly the bug this
   *  split fixes (see resolveKey in bootstrap.ts). */
  onPending?: (p: { key: string; cwd: string; requestId: string; title: string; body: string; toolName: string; input: unknown; ask?: AskContext; syncOnly?: boolean }) => void;
  /** Fired when a request is handed straight back to the vendor instead of being
   *  held — today only the sub-agent pass-through. The point is that tlive is
   *  holding the whole request at that instant (tool, input, agentId) while the
   *  only other signal the user would get, CC's permission_prompt notification,
   *  carries neither tool name nor agentId and so can say nothing useful. Without
   *  this the blocked sub-agent is invisible.
   *
   *  Informational only: the dialog it refers to can be answered at the keyboard
   *  and nowhere else, because CC awaits the hook before building the dialog, so
   *  by the time it exists this hook invocation is over. Consumers must not offer
   *  an Allow/Deny affordance for it. `agentId` + `toolName` are carried because
   *  together they are the one pair that also comes back on the sub-agent's
   *  PostToolUse, which is how the notice gets retired.
   *
   *  `input` is the raw tool input, carried so a consumer can summarize the
   *  call itself rather than parse the rendered card back apart. */
  onPassthrough?: (p: { key: string; cwd: string; agentId: string; toolName: string; title: string; body: string; input: unknown }) => void;
  /** Fired when the request resolves (answered / timed out / deferred after a card). Same key/cwd split as onPending.
   *  message:带理由的拒绝所携带的文本(引用回复而来)—— 供回写区分
   *  `Denied` 与 `Denied with guidance`。
   *  updatedInput:AskUserQuestion 的答案(allow + updatedInput.answers,见
   *  ask-renderer)—— 供结算卡回写"Answered: …"。 */
  onResolved?: (p: { outcomeLabel?: string; key: string; cwd: string; requestId: string; decision: Decision; message?: string; updatedInput?: unknown }) => void;
  /** 发 IM 卡前的静默期(秒)。本地秒答的审批在此窗口内 cancel → 卡永不发出
   *  (键盘前零刷屏)。0 = 立即发。web 广播(onPending)不受影响。 */
  graceSec: () => number;
  /** 子 agent(请求带 agentId)的审批是否也 hold 等远程答。默认(缺省/false)=
   *  pass-through:立即 defer(→ shim 输出 {} → CC 原生处理:交互终端弹本地框、
   *  无头 auto-deny)。理由:被后台化的子 agent 在同步 hook 被 hold 期间**没有**
   *  并行本地框(只有主会话有,先答先得 —— 真机实测),所以 hold 一个子 agent 会
   *  引入一个 CC 自己根本不会有的阻塞,且超时前没有本地兜底。tlive 因此默认对
   *  子 agent 完全透明;想手机远程批子 agent 的人切到顶档 posture(`mode: all`,
   *  见 src/kernel/config/mode.ts)opt-in 打开。
   *
   *  机制(从 CC 二进制读出,2.1.216–2.1.220 一致):CC 给"能弹框的异步 agent"
   *  的权限上下文置 `awaitAutomatedChecksBeforeDialog`,于是它**先 await 完
   *  PermissionRequest hook 再决定要不要建框** —— hook 给了决定,框就永不渲染。
   *  主会话不设这个 flag:hook 跑在与框并行的后台任务里,由一个 claim 闩锁先答
   *  先得,所以主会话 hold 住不会失去终端。又:自 CC 2.1.198 起子代理默认后台
   *  运行(`status: "async_launched"`),所以这条几乎覆盖所有子代理。 */
  holdSubagents?: () => boolean;
  /** Whether a headless session's request (`claude -p`, an Agent SDK host) is
   *  held for a remote answer. Default (absent/false) = pass-through: defer →
   *  shim `{}` → Claude Code's own outcome, which is a denial under -p or the
   *  SDK host's own permission callback. Such a session has no terminal dialog
   *  at all, so holding it makes tlive the ONLY way out and the run stalls
   *  until somebody answers or the window ends. Same trade as sub-agents, so
   *  the same rung opts in (`mode: all`). Claude Code fires PermissionRequest
   *  under -p only since 2.1.268; before that this case did not exist. */
  holdHeadless?: () => boolean;
  /** 超时动作(opt-in)。默认(缺省/`'defer'`)= 超时落回 `{}`(CC 原生:本地框
   *  继续等 / 无头 auto-deny),绝不自动决定。`'deny'` = 超时即拒(带"timed out"
   *  说明),让 turn 得以结束 → 续跑卡可重定向。deny 是安全方向,不破 never-auto-
   *  allow 地板。只作用于**真的 hold 到超时**的请求,不影响答复面缺失的即时 defer。 */
  timeoutAction?: () => 'defer' | 'deny';
  /** Diagnostics. Called once per outcome of requestPermission with a stable
   *  `reason` tag, and once again when a held request resolves. Identity fields
   *  only — never the tool input, which can carry secrets.
   *
   *  This exists because "why didn't tlive hold this one?" was unanswerable from
   *  the outside: five separate paths return without a card (policy allow,
   *  sub-agent pass-through, no answer surface, timeout, caller gone) and they
   *  are indistinguishable in the log, which turned one regression into several
   *  rounds of guesswork. */
  log?: (event: string, fields: Record<string, unknown>) => void;
}

/** 超时改判为 deny 时给 agent 的说明——让它知道不是硬拒、是没人及时答,可重试。 */
const TIMEOUT_DENY_MESSAGE = 'Approval timed out — no one answered within the window, so the tool was not run. Ask again if it is still needed.';

/** Unanswered request auto-defers after this (s). Must be < shim IPC (590s) < hook timeout (600s). */
const PERMISSION_TIMEOUT_SEC = 580;

const DELIVERY_TIMEOUT_MS = 10_000;

// 原生标识随待审记录一并回收，避免过期、交还或断线后残留第二份映射。
interface NativeIds {
  nativeRequestId?: number | string;
  nativeItemId?: string;
}

export type OrcaSubmit = (action: OrcaAction, updatedInput?: unknown) =>
  Promise<'accepted' | 'stale' | 'local' | 'unknown' | { localAnswers: Record<string, string> }>;

function localAnswer(answers: Record<string, string>) {
  return { decision: 'local' as const, outcomeLabel: 'Answered in Orca', updatedInput: { answers } };
}

// 只保留原卡的回写能力，交还后不再保留可操作的路由项。
type OrcaResult = { decision: Decision; outcomeLabel?: string; answer: string | null };
export type OrcaHandback = {
  stopOptionId?: string;
  active: boolean;
  outcome: Promise<string | undefined>;
};

interface PendingEntry extends NativeIds {
  settled?: Promise<OrcaResult>;
  orcaHandback?: OrcaHandback;
  orca?: boolean;
  localReview?: boolean;
  syncOnly?: boolean;
  grant?: string;
  resolve: (d: { outcomeLabel?: string; decision: Decision; message?: string; updatedInput?: unknown }) => void;
  key: string;
  toolName: string;
  sessionId?: string;
  agentId?: string;
}

/** 关联字段匹配:双方都带且非空才比较;任一侧缺失 = 通配(保守,宁可多释放
 *  一张卡——释放只是 {} pass-through,绝不 auto-allow)。 */
function fieldMatches(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return true;
  return a === b;
}

export class PermissionRouter {
  // 外层按注册键撤销，内层用元组编码避免不同来源或代理的同名工具碰撞。
  private grants = new Map<string, Set<string>>();
  private pending = new Map<string, PendingEntry>();
  /** requestId → which surface settled it, read once by requestPermission when
   *  its await returns. Set by whoever resolves; absent means nothing claimed it. */
  private resolvedBy = new Map<string, string>();
  constructor(private deps: PermissionRouterDeps) {}

  /** `key` is the session's registry identity — used for pending-map matching
   *  (cancel/mute/card-routing) exactly like `cancel()`'s `key` opt. `cwd` is
   *  the real working directory; this layer never matches on it, it is only
   *  threaded through to onPending/onResolved so the registry can display the
   *  real directory without the router having to know what a registry is.
   *  Keeping them as two required, separate fields is the whole point of this
   *  split — collapsing them back into one is the bug (see bootstrap.ts's
   *  resolveKey doc comment). */
  async requestPermission(opts: NativeIds & { orcaSubmit?: OrcaSubmit; orcaHandback?: OrcaHandback; key: string; cwd: string; toolName: string; input: unknown; permissionMode?: string; timeoutSec?: number; vendor?: HookVendor; sessionId?: string; agentId?: string; headless?: boolean; graceSec?: number; syncOnly?: boolean; onAbandoned?: (cb: () => void) => void }): Promise<{ decision: Decision; message?: string; updatedInput?: unknown; explicitlyApproved?: true }> {
    // Identity only — the tool input can carry secrets and never goes to the log.
    const who = {
      key: opts.key,
      toolName: opts.toolName,
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      ...(opts.agentId ? { agentId: opts.agentId } : {}),
    };
    const outcome = (reason: string, extra?: Record<string, unknown>): void =>
      this.deps.log?.('permission.outcome', { ...who, reason, ...extra });

    // Policy first: an auto-allow (read-only / trust switch) skips the card even when muted.
    const pd = opts.orcaSubmit ? { decision: 'ask' } as const : this.deps.policyDecide({ toolName: opts.toolName, input: opts.input, permissionMode: opts.permissionMode });
    if (pd.decision === 'allow') {
      outcome('policy-allow', { ...(pd.reason ? { policyReason: pd.reason } : {}) });
      return { decision: 'allow' };
    }

    const grant = !opts.orcaSubmit && typeof opts.sessionId === 'string' && opts.sessionId.trim()
      && typeof opts.toolName === 'string' && opts.toolName.trim() && opts.toolName !== '(unknown)'
      && opts.toolName !== 'call_mcp_tool' && !opts.toolName.startsWith('antigravity:')
      && (!opts.toolName.startsWith('mcp:') || /^mcp:[^/\s]+\/[^/\s]+$/.test(opts.toolName))
      ? JSON.stringify([opts.vendor ?? 'claude', opts.sessionId, opts.agentId ?? null, opts.toolName])
      : undefined;
    if (grant && this.grants.get(opts.key)?.has(grant)) {
      outcome('policy-allow', { policyReason: 'session-tool' });
      return { decision: 'allow' };
    }

    // Sub-agent pass-through (方案①): stay transparent for backgrounded/async
    // sub-agents by default (see holdSubagents doc). Holding one blocks it with no
    // parallel local dialog until the window times out — a block CC never has on its
    // own. defer → shim {} → CC-native (local dialog if interactive, else auto-deny).
    // Runs AFTER the policy allow-check, so a safe/trusted sub-agent tool still
    // auto-allows; the top posture rung (`mode: all`) makes sub-agent approvals
    // remotely answerable instead.
    if (opts.agentId && !(this.deps.holdSubagents?.() ?? false)) {
      outcome('subagent-passthrough');
      // Handed back — but say what was handed back, while we still hold the
      // details. See onPassthrough for why this is the only chance to.
      if (this.deps.onPassthrough) {
        const { title, body } = this.deps.renderCard({ toolName: opts.toolName, input: opts.input });
        this.deps.onPassthrough({ key: opts.key, cwd: opts.cwd, agentId: opts.agentId, toolName: opts.toolName, title, body, input: opts.input });
      }
      return { decision: 'defer' };
    }

    // Headless pass-through (see holdHeadless). No notice, unlike a sub-agent:
    // the defer IS the outcome — Claude Code denies, or the SDK host decides —
    // and there is no dialog anywhere for a notice to point at.
    if (opts.headless && !(this.deps.holdHeadless?.() ?? false)) {
      outcome('headless-passthrough');
      return { decision: 'defer' };
    }

    // Answer-surface gate: fall back to the local terminal (defer) only when
    // NOBODY can answer remotely. Muting IM (/mute) no longer defers on its own
    // — it just silences the IM card (see push() below); any live dashboard
    // client remains an independent answer path (the desktop toast is only a
    // pointer to it, never an answer surface itself).
    const targets = this.deps.configuredChats().filter(t => !opts.orcaSubmit || t.channel === 'feishu');
    const imUsable = targets.length > 0 && !this.deps.isMuted(opts.key);
    const webUsable = this.deps.hasWebClients();
    const localUsable = this.deps.hasLocalAnswerPath();
    if (!imUsable && !webUsable && !localUsable) {
      // Each input is recorded, not just the verdict: "no answer surface" says
      // nothing about WHICH surface was missing, and that is the whole question.
      outcome('no-answer-surface', { chatTargets: targets.length, muted: this.deps.isMuted(opts.key), webUsable, localUsable });
      return { decision: 'defer' };
    }

    const requestId = randomUUID();
    const agy = !opts.orcaSubmit && opts.vendor === 'antigravity';
    const preview = this.deps.renderCard({ toolName: opts.toolName, input: opts.input, ...(agy ? { reviewCwd: opts.cwd } : {}) });
    const { title, ask } = preview;
    // 身份与预览必须同时可靠。IM、看板和迟到的旧客户端共用这份待审记录。
    const codexCommand = !opts.orcaSubmit && opts.vendor === 'codex' && opts.syncOnly === true && opts.toolName === 'Bash';
    const localReview = (agy && !grant) || ((agy || codexCommand) && !!preview.incomplete);
    const body = localReview
      ? `Review locally: ${!grant ? 'session or tool details are incomplete' : 'preview is truncated or masked'}.${preview.body}`
      : preview.body;
    let windowTimer: NodeJS.Timeout | undefined;
    let sendTimer: NodeJS.Timeout | undefined;
    // 飞书发卡可能晚于本地作答。让迟到的消息也能读到同一个结算结果。
    let settle: ((result: OrcaResult) => void) | undefined;
    const settled = opts.orcaSubmit ? new Promise<OrcaResult>(resolve => { settle = resolve; }) : undefined;
    let result = await new Promise<{ outcomeLabel?: string; decision: Decision; message?: string; updatedInput?: unknown }>((resolve) => {
      this.pending.set(requestId, {
        resolve, settled, orca: !!opts.orcaSubmit, orcaHandback: opts.orcaHandback, localReview, grant: localReview ? undefined : grant, syncOnly: opts.syncOnly,
        nativeRequestId: opts.nativeRequestId, nativeItemId: opts.nativeItemId,
        key: opts.key,
        toolName: opts.toolName,
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
        ...(opts.agentId ? { agentId: opts.agentId } : {}),
      });
      const effectiveGrace = opts.syncOnly ? 0 : opts.graceSec ?? this.deps.graceSec();
      outcome('held', { requestId, chatTargets: targets.length, webUsable, localUsable, graceSec: effectiveGrace, windowSec: opts.timeoutSec ?? PERMISSION_TIMEOUT_SEC });
      windowTimer = setTimeout(() => {
        if (this.pending.has(requestId)) {
          this.pending.delete(requestId);
          this.resolvedBy.set(requestId, 'timeout');
          // Held-then-timed-out: 'deny' (opt-in) ends it so the turn can move on
          // and the continue card can redirect; 'defer' (default) falls back to
          // CC-native (local dialog / auto-deny), never auto-deciding.
          resolve(!opts.orcaSubmit && this.deps.timeoutAction?.() === 'deny'
            ? { decision: 'deny', message: TIMEOUT_DENY_MESSAGE }
            : { decision: 'defer' });
        }
      }, (opts.timeoutSec ?? PERMISSION_TIMEOUT_SEC) * 1000).unref();
      // 调用方死亡 → 放弃该 pending。判据零误判:answer()/cancel() 都先
      // pending.delete() 再 resolve,所以此时 has() 为真 ⟺ 真的没人答过。
      opts.onAbandoned?.(() => {
        if (this.pending.has(requestId)) {
          this.pending.delete(requestId);
          this.resolvedBy.set(requestId, 'caller-gone');
          resolve({ decision: 'gone' });
        }
      });
      // web 立即 —— dashboard 是 pull 视图,不该等 grace。
      this.deps.onPending?.({
        key: opts.key, cwd: opts.cwd, requestId, title, body, toolName: opts.toolName, input: opts.input,
        ...(ask ? { ask } : {}),
        ...(opts.syncOnly ? { syncOnly: true } : {}),
      });
      // IM 卡走 grace:开火时 pending 还在才发。cancel()/answer() 都先 delete
      // 再 resolve,所以这一句就是权威判据,不需要额外的取消令牌。
      const push = (): void => {
        if (!this.pending.has(requestId)) return;
        // 同步 hook 没有并行本地框。任一路已送达或仍可用看板时，继续等待正常审批窗口。
        const releaseIfUnreachable = (reason: 'delivery-timeout' | 'undelivered'): void => {
          if (!opts.syncOnly || !this.pending.has(requestId)) return;
          if (this.deps.hasWebClients() || this.deps.hasLocalAnswerPath()) return;
          this.pending.delete(requestId);
          this.resolvedBy.set(requestId, reason);
          resolve({ decision: 'defer' });
        };
        if (!targets.length || this.deps.isMuted(opts.key)) return releaseIfUnreachable('undelivered');
        if (opts.syncOnly) sendTimer = setTimeout(() => releaseIfUnreachable('delivery-timeout'), DELIVERY_TIMEOUT_MS).unref();
        let failures = 0;
        const deliver = async (target: PermChat): Promise<void> => {
          try {
            // IM 回复和标签均使用注册键定位会话。
            await this.deps.sendToChat(target, { title, body, requestId, toolName: opts.toolName, cwd: opts.key, ...(ask ? { ask } : {}), ...(opts.agentId ? { agentId: opts.agentId } : {}), ...(opts.syncOnly ? { syncOnly: true } : {}) });
            if (opts.syncOnly) clearTimeout(sendTimer);
          } catch {
            this.deps.log?.('permission.card.undelivered', { requestId, channel: target.channel, error: 'send-failed' });
            if (++failures === targets.length) releaseIfUnreachable('undelivered');
          }
        };
        for (const target of targets) void deliver(target);
      };
      if (effectiveGrace > 0) sendTimer = setTimeout(push, effectiveGrace * 1000).unref();
      else push();
    });
    clearTimeout(windowTimer);
    clearTimeout(sendTimer);
    // `by` is the answer surface that won the race — the single most useful field
    // when the question is "did the terminal or the phone settle this one".
    const by = this.resolvedBy.get(requestId) ?? 'unknown';
    this.resolvedBy.delete(requestId);
    // IM 点击只认领本地卡。Orca 按原生版本仲裁，确认前不能把飞书卡改成已批准。
    let outcomeLabel: string | undefined;
    if (opts.orcaSubmit) {
      if (by === 'remote' && (result.decision === 'allow' || result.decision === 'deny' || result.decision === 'stop')) {
        const state = await opts.orcaSubmit(result.decision, result.updatedInput).catch(() => 'unknown');
        if (typeof state === 'object') {
          result = localAnswer(state.localAnswers);
          outcomeLabel = result.outcomeLabel;
        } else if (state !== 'accepted') {
          result = { decision: 'local' };
          // 点击已先认领卡片。宿主先完成时，共用轮询已核对的回执，不重新提交。
          outcomeLabel = state === 'stale' ? await opts.orcaHandback?.outcome ?? 'Closed in Orca'
            : state === 'unknown' ? 'Not confirmed · Check Orca' : 'Answer in Orca';
        } else delete result.message;
      } else {
        outcomeLabel = result.outcomeLabel ?? (result.decision === 'local' ? 'Closed in Orca' : 'Answer in Orca');
      }
    }
    settle?.({ decision: result.decision, outcomeLabel, answer: ask ? extractAskAnswer(result.updatedInput) : null });
    this.deps.log?.('permission.resolved', { ...who, requestId, decision: result.decision, by });
    this.deps.onResolved?.({ ...(outcomeLabel ? { outcomeLabel } : {}), key: opts.key, cwd: opts.cwd, requestId, decision: result.decision, ...(result.message ? { message: result.message } : {}), ...(result.updatedInput !== undefined ? { updatedInput: result.updatedInput } : {}) });
    // 仅标记身份明确、由用户本次批准的工具。策略、会话记忆和信任开关均保留原生检查。
    if (agy && !localReview && by === 'remote' && result.decision === 'allow') {
      return { ...result, explicitlyApproved: true };
    }
    return result;
  }

  /** Approvals currently waiting for an answer (desktop notification count). */
  pendingCount(): number {
    return this.pending.size;
  }

  requiresLocalReview(requestId: string): boolean {
    return this.pending.get(requestId)?.localReview === true;
  }

  isOrca(requestId: string): boolean {
    return this.pending.get(requestId)?.orca === true;
  }

  orcaSettlement(requestId: string): Promise<OrcaResult> | undefined {
    return this.pending.get(requestId)?.settled;
  }

  orcaHandback(requestId: string): Readonly<OrcaHandback> | undefined {
    return this.pending.get(requestId)?.orcaHandback;
  }

  canGrant(requestId: string): boolean {
    return !!this.pending.get(requestId)?.grant;
  }

  isPending(requestId: string): boolean {
    return this.pending.has(requestId);
  }

  /** Held requests carrying an agentId — i.e. sub-agent requests currently held
   *  under the `all` posture. Used to gate the "dropping out of `all` leaves
   *  already-held sub-agent requests stranded" IM notice: `all` is the only
   *  rung that holds sub-agent requests at all, so a lower rung can only ever
   *  strand ones that were held before the switch. A held main-session request
   *  (no agentId) is never counted here. See heldSyncCount for synchronous hooks. */
  heldSubagentCount(): number {
    let n = 0;
    for (const e of this.pending.values()) if (e.agentId) n++;
    return n;
  }

  heldSyncCount(): number {
    let n = 0;
    for (const entry of this.pending.values()) if (entry.syncOnly) n++;
    return n;
  }

  /** 只使用服务端待审记录，缺少可靠身份时只批准本次。 */
  answerAlways(requestId: string): boolean {
    const entry = this.pending.get(requestId);
    if (!entry || entry.orca || !this.answer(requestId, true)) return false;
    if (entry.grant) {
      const tools = this.grants.get(entry.key) ?? new Set<string>();
      tools.add(entry.grant);
      this.grants.set(entry.key, tools);
    }
    return true;
  }

  clearGrants(key?: string): void {
    if (key === undefined) this.grants.clear();
    else this.grants.delete(key);
  }

  /** True when a held request exists for this session — the daemon's dedupe
   *  test for an incoming Notification(permission_prompt): a held card already
   *  owns every answer surface, so the notification adds nothing (issue #49).
   *  sessionId matching is the same conservative wildcard as cancel()'s.
   *
   *  Deliberately session-wide, with no agentId parameter: the caller's event
   *  (permission_prompt) has no agent_id to pass, and CC reports the main
   *  session's id for sub-agent hooks too, so nothing finer is knowable. Read
   *  this as "some card is live under this key", not "the card for THAT dialog".
   *  Callers must therefore only use it where a wrong answer is cosmetic. */
  hasPendingFor(opts: { key: string; sessionId?: string }): boolean {
    for (const e of this.pending.values()) {
      if (e.key !== opts.key) continue;
      if (!fieldMatches(e.sessionId, opts.sessionId)) continue;
      return true;
    }
    return false;
  }

  /** Graceful shutdown: resolve every held request as pass-through `defer`
   *  (CC-native fallback, the safe direction — never auto-decides). The caller
   *  (shim) then gets a clean reply and resolves normally, instead of its
   *  connection being abruptly destroyed and rejecting. Call BEFORE ipc.close()
   *  and let the replies flush. */
  settleAllPending(): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      this.resolvedBy.set(id, 'daemon-shutdown');
      entry.resolve({ decision: 'defer' });
    }
  }

  /** 返回 true = 命中并已 resolve;false = 无此 pending(卡已 stale:daemon
   *  重启 / 已超时 / 会话已结束)。调用方据此告知用户,而非静默丢弃。
   *  updatedInput:AskUserQuestion 作答走 approved=true(allow)+ updatedInput
   *  (echo questions + answers),CC 据此把工具当"已回答"正常跑,自己生成干净
   *  反馈 —— 不再是 deny+message 的 Error 外壳(见 ask-renderer)。 */
  answer(requestId: string, approved: boolean, message?: string, updatedInput?: unknown): boolean {
    if (typeof approved !== 'boolean') return false;
    const e = this.pending.get(requestId);
    // deny、引用回复和旧看板传入的 false 都不代表用户同意停止本轮。
    if (!e || (!approved && e.orcaHandback?.stopOptionId)) return false;
    if (approved && e.localReview) return this.handBack(requestId);
    this.pending.delete(requestId);
    this.resolvedBy.set(requestId, 'remote');
    e.resolve({ decision: approved ? 'allow' : 'deny', ...(message ? { message } : {}), ...(updatedInput !== undefined ? { updatedInput } : {}) });
    return true;
  }

  stopOrcaTurn(requestId: string): boolean {
    const e = this.pending.get(requestId);
    if (!e?.orca || !e.orcaHandback?.stopOptionId) return false;
    this.pending.delete(requestId);
    this.resolvedBy.set(requestId, 'remote');
    e.resolve({ decision: 'stop' });
    return true;
  }

  /** "Answer at the terminal instead" — hand ONE held request back to CC now
   *  instead of waiting out the window. The shim then writes {} and CC builds
   *  the dialog in the terminal (实测:defer 之后框立刻出现). Returns false when
   *  the card is already stale, so the caller can say so rather than going quiet.
   *  Never auto-allows: handing back is a pass-through, not a decision. */
  handBack(requestId: string): boolean {
    const e = this.pending.get(requestId);
    if (!e) return false;
    this.pending.delete(requestId);
    if (e.orcaHandback) e.orcaHandback.active = true;
    this.resolvedBy.set(requestId, 'handed-back');
    e.resolve({ decision: 'handback' });
    return true;
  }

  /** The user answered in the local terminal (PostToolUse / PermissionDenied /
   *  UserPromptSubmit / Stop observed) — release matching pending shims.
   *  `toolName` omitted = every pending request for the key.
   *  sessionId:双方都带才比较,缺失 = 通配。
   *  matchAgent 三态:undefined = 任意 agent(prompt/stop 清场);null = 仅主
   *  会话的卡(回答者是主会话,不得误放子 agent 的同 tool 卡);字符串 = 仅该
   *  agent 的卡。Never auto-allows —— 释放只是 {} pass-through。 */
  cancel(opts: NativeIds & { readOrcaAnswers?: () => Promise<Record<string, string> | undefined>; outcomeLabel?: string; key: string; toolName?: string; sessionId?: string; matchAgent?: string | null; keepOrcaItem?: string; settleOrcaCommands?: boolean; skipSync?: boolean }): number {
    let n = 0;
    for (const [rid, e] of [...this.pending]) {
      if (e.key !== opts.key) continue;
      if (opts.nativeRequestId !== undefined && e.nativeRequestId !== opts.nativeRequestId) continue;
      if (opts.nativeItemId !== undefined && e.nativeItemId !== opts.nativeItemId) continue;
      if (opts.keepOrcaItem && e.orca && e.nativeItemId === opts.keepOrcaItem) continue;
      if (opts.skipSync && (e.syncOnly || e.orca)) continue;
      if (opts.toolName !== undefined && e.toolName !== opts.toolName) continue;
      if (!fieldMatches(e.sessionId, opts.sessionId)) continue;
      if (opts.matchAgent !== undefined && e.agentId !== (opts.matchAgent ?? undefined)) continue;
      this.pending.delete(rid);
      this.resolvedBy.set(rid, 'local-terminal');
      // 先撤销远端操作权，再等本地答案的最终回执。只有原生题能回填选项。
      if (opts.settleOrcaCommands && e.orcaHandback) {
        // Stop 或离开待办列表都不能证明审批结果，只等待同一项的原生回执。
        void e.orcaHandback.outcome.then(outcomeLabel => e.resolve({ decision: 'local', outcomeLabel }));
      } else if (e.orca && e.toolName === 'AskUserQuestion' && opts.readOrcaAnswers) {
        void opts.readOrcaAnswers().catch(() => undefined).then(answers => e.resolve(answers
          ? localAnswer(answers)
          : { decision: 'local' }));
      } else {
        e.resolve({ decision: 'local', ...(opts.outcomeLabel ? { outcomeLabel: opts.outcomeLabel } : {}) });
      }
      n++;
    }
    return n;
  }
}
