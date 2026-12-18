import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { dirname, isAbsolute, join } from 'node:path';

export type HistoryRow = {
  itemId: string; revision: number; sequence: number; shortened?: boolean; recovered?: boolean; agentId?: string;
  body: { kind: string; role?: string; blocks?: {
    type: string; text?: string; name?: string; callId?: string; input?: { questions?: { title: string; options?: string[] }[] };
  }[] };
};

type Submission = {
  clientMessageId: string; queuedMessageId?: string; fence: number; dispatchState: string; notAnswered?: unknown;
};

export function replyText(row: HistoryRow) {
  const blocks = row.body.blocks;
  if (row.agentId || row.recovered || row.shortened || row.body.kind !== 'message' || row.body.role !== 'user' ||
      blocks?.length !== 1 || blocks[0].type !== 'text' || typeof blocks[0].text !== 'string') return;
  return blocks[0].text;
}

export function receiptState(rows: Submission[], id: string, fence: number,
                             queuedReply?: { items: HistoryRow[]; text: string }) {
  const matches = rows.filter(s => s.clientMessageId === id || (queuedReply && s.queuedMessageId === id));
  if (!matches.length) return 'pending';
  const [s] = matches;
  if (matches.length !== 1 || s.fence !== fence || s.notAnswered || s.dispatchState === 'rejected') return 'rejected';
  if (s.dispatchState !== 'accepted') return 'pending';
  // 排队后 Orca 用新 ID 提交，原操作 ID 留在 queuedMessageId。排队中的内容可编辑，
  // 必须用最终消息逐字核对引用和选项。仅凭队列 ID 不能断言用户选了什么。
  if (queuedReply && s.queuedMessageId === id) {
    if (typeof s.clientMessageId !== 'string' || !s.clientMessageId) return 'rejected';
    const items = queuedReply.items.filter(row => row.itemId === 'orca:' + s.clientMessageId);
    if (!items.length) return 'pending';
    if (items.length !== 1 || replyText(items[0]) !== queuedReply.text) return 'rejected';
  }
  return 'accepted';
}

// 仅由守护进程配置选择本地 profile。绝不从 hook、聊天文本或远程目标接收连接地址。
export async function localOrca(profile: string) {
  const uid = process.getuid?.();
  const privateDir = async (path: string) => {
    const s = await lstat(path);
    if (!isAbsolute(path) || uid === undefined || s.uid !== uid || !s.isDirectory() || (s.mode & 0o022)) throw Error('orca-profile');
  };
  await privateDir(profile);
  const file = join(profile, 'orca-runtime.json');
  const stat = await lstat(file);
  if (stat.uid !== uid || !stat.isFile() || (stat.mode & 0o077) || stat.size > 65536) throw Error('orca-profile');
  const { runtimeId, authToken, transports } = JSON.parse(await readFile(file, 'utf8'));
  const path = transports?.find((t: {kind: string}) => t.kind === 'unix')?.endpoint;
  if (!path || typeof authToken !== 'string' || !authToken || typeof runtimeId !== 'string' || !runtimeId) throw Error('orca-runtime');
  await privateDir(dirname(path));
  const endpoint = await lstat(path);
  if (!endpoint.isSocket() || endpoint.uid !== uid) throw Error('orca-socket');

  // 单次请求单连接。版本、身份和大小不符时只终止转发，不把原始异常或历史内容写入日志。
  function call(method: string, params: object): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const socket = createConnection(path);
      const timeout = setTimeout(fail, 3000);
      let buf = '';
      function fail() {
        socket.destroy();
        reject(Error('orca-unavailable'));
      }
      socket.once('connect', () => socket.write(JSON.stringify({ id, authToken, method, params }) + '\n'));
      socket.once('error', fail).once('close', () => { clearTimeout(timeout); reject(Error('orca-closed')); });
      socket.setEncoding('utf8').on('data', chunk => {
        buf += chunk;
        if (buf.length > 4 * 1024 * 1024) return fail();
        if (!buf.includes('\n')) return;
        try {
          const r = JSON.parse(buf.slice(0, buf.indexOf('\n')));
          if (r.id !== id || r.ok !== true || r._meta?.runtimeId !== runtimeId) return fail();
          resolve(r.result);
          socket.destroy();
        } catch { fail(); }
      });
    });
  }
  // 原生审批和异步答复都使用宿主的操作摘要。发送消息还需要核对回执的客户端 ID。
  function envelopeFor(sessionId: string, fence: number, method: string, fields: object) {
    const canonical = JSON.stringify({ fields, method, sessionId }, (_, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value);
    return { sessionId, expectedRuntimeFence: fence,
      clientOperationId: Date.now() + '-' + randomUUID().replaceAll('-', ''),
      payloadFingerprint: createHash('sha256').update(canonical).digest('hex') };
  }
  return {
    async history(sessionId: string, limit = 1, cursor?: { epoch: string; sequence: number }) {
      const result = await call('agentSession.history', { sessionId, limit,
        ...(cursor ? { direction: 'before', cursor } : { direction: 'tail' }) });
      const page = result?.page;
      if (result?.ok !== true || page?.sessionId !== sessionId || !Number.isSafeInteger(page.fence) || page.fence < 1 ||
          !page.epoch || !Array.isArray(page.actionablePromptIds)) throw Error('orca-history');
      const next = page.hasOlder ? page.window?.nextCursor : undefined;
      if (page.hasOlder && (next?.epoch !== page.epoch || !Number.isSafeInteger(next.sequence) ||
          next.sequence < 0 || (cursor && next.sequence >= cursor.sequence))) throw Error('orca-history-cursor');
      // nextCursor 是向前翻页的边界。只有 liveCursor 表示整个会话的最新版本。
      const live = page.liveCursor;
      const version: number | undefined = live?.epoch === page.epoch && Number.isSafeInteger(live.sequence) &&
        live.sequence >= 0 ? live.sequence : undefined;
      return { version, before: next ? { epoch: page.epoch as string, sequence: next.sequence as number } : undefined,
        submissions: (page.submissions ?? []) as Submission[],
        items: (page.items ?? []) as HistoryRow[], queued: !!page.queuedMessages?.length,
        providerId: result.providerSession?.id as string | undefined,
        epoch: page.epoch as string, fence: page.fence as number, active: page.actionablePromptIds as string[], working: page.working };
    },
    async waiting(sessionId: string): Promise<boolean> {
      const result = await call('agent.list', { state: 'waiting' });
      return result?.agents?.some((row: Record<string, unknown>) => row.kind === 'chat' && row.agent === 'codex' &&
        row.orcaSessionId === sessionId && row.state === 'waiting') === true;
    },
    async answerMessage(sessionId: string, fence: number, text: string) {
      const fields = { body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text }] } };
      const envelope = envelopeFor(sessionId, fence, 'agentSession.send', fields);
      const id = envelope.clientOperationId;
      // 断线也可能发生在宿主已接收之后。保留这一次的 ID，只允许补查，不重发。
      const r = await call('agentSession.send', { envelope, ...fields }).catch(() => undefined);
      const submission = r?.value?.submission;
      const returnedId = r?.value?.clientMessageId;
      const queued = submission?.queuedMessageId === id;
      if (r?.ok === false || (returnedId && returnedId !== id && !(queued && returnedId === submission.clientMessageId)) ||
          (submission && !queued && submission.clientMessageId !== id)) return { id, state: 'rejected' };
      // 首次响应没有最终正文。即使已经出队，也需补查消息才能确认。
      return { id, state: r?.ok === true && returnedId && submission
        ? receiptState([submission], id, fence, { items: [], text }) : 'pending' };
    },
    async item(sessionId: string, itemId: string) {
      const { item } = await call('agentSession.item', { sessionId, itemId });
      return item?.itemId === itemId && !item.shortened && !item.recovered ? item : null;
    },
    async respond(sessionId: string, fence: number, kind: 'approval' | 'question', fields: object) {
      const envelope = envelopeFor(sessionId, fence, 'agentSession.respondTo:' + kind, fields);
      const r = await call(kind === 'approval' ? 'agentSession.respondToApproval' : 'agentSession.respondToQuestion', { envelope, ...fields });
      return { receipt: r?.ok === true ? r.value : null, stale: r?.ok === false && r.refusal?.reason === 'stale' };
    },
  };
}
