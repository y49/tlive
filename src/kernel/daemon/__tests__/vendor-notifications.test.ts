import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:net';
import { randomUUID, createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { buildCard } from '../../../adapters/im/feishu.js';
import { newHome } from '../../__tests__/temp-home.js';
import { until } from '../../__tests__/wait.js';
import { bootstrapDaemon, STALE_CARD_NOTICE, type DaemonHandle } from '../bootstrap.js';
import { request } from '../../ipc/client.js';
import type { IMAdapter, OutgoingMessage, IncomingEnvelope } from '../../contracts/im-adapter.js';

const dir = newHome();
const cli = join(dir, 'cli.mjs');
let d: DaemonHandle;
let home: string;
const cx = { cwd: '/project', session_id: 'cx', tool_name: 'Bash', tool_input: { command: 'date' } };
const ag = { cwd: '/project', conversationId: 'ag', toolCall: { id: 'A', name: 'run_command', args: { CommandLine: 'date' } } };

beforeAll(async () => {
  // 从当前源码打包，避免误测已安装的全局 CLI 或过期的 dist。
  await build({ entryPoints: [fileURLToPath(new URL('../../../cli/main.ts', import.meta.url))],
    bundle: true, packages: 'external', platform: 'node', format: 'esm', splitting: true, outdir: dir, entryNames: 'cli', outExtension: { '.js': '.mjs' } });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(async () => {
  await d?.shutdown();
  vi.restoreAllMocks();
  if (home) rmSync(home, { recursive: true, force: true });
});

async function start(grace = 0, native = false, allowedSenders: unknown = [{ channel: 'feishu', userId: 'u' }]) {
  home = newHome();
  const sent: OutgoingMessage[] = [];
  let inbound: (e: IncomingEnvelope) => void;
  const adapter: IMAdapter = {
    channel: 'feishu', async start() {}, async stop() {}, isConnected: () => 'connected',
    async send(msg) { sent.push(msg); return { messageId: String(sent.length) }; },
    async edit() {}, onInbound(cb) { inbound = cb; },
  };
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    ...(native ? { orca: { profile: home }, allowedSenders } : {}),
    mode: 'full', daemon: { autoStart: false }, codex: { companion: false }, web: { enabled: false },
    approvals: { continueGraceSec: grace }, adapters: { feishu: { chatId: 'demo' } },
  }));
  d = await bootstrapDaemon({ home, imAdapters: [adapter], sweepMs: 25 });
  const click = (text: string, extra: Partial<IncomingEnvelope> = {}) =>
    inbound({ channel: 'feishu', userId: 'u', messageId: 'm', chatId: 'demo', ts: 1, text, ...extra });
  return { sent, adapter, click };
}

function hook(vendor: 'codex' | 'antigravity', event: string, raw: object, orcaId?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [cli, 'hook', '--' + vendor, event], {
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TLIVE_HOME: home, HOME: home, ...(orcaId ? { ORCA_STRUCTURED_SESSION: '1', ORCA_AGENT_SESSION_ID: orcaId } : {}) }, timeout: 7000,
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin!.on('error', (e: NodeJS.ErrnoException) => { if (e.code !== 'EPIPE') reject(e); });
    child.stdin!.end(JSON.stringify(raw));
  });
}

it('isolates failed sends, logs no raw error and still delivers the next turn', async () => {
  const { adapter, sent } = await start();
  const log = vi.spyOn(console, 'log');
  const send = vi.spyOn(adapter, 'send').mockRejectedValueOnce(Error('token=PRIVATE_SAMPLE'));
  expect(await hook('codex', 'stop', cx)).toBe('{}');
  await until(() => expect(send).toHaveBeenCalledOnce());
  await hook('codex', 'stop', { ...cx, last_assistant_message: 'recovered' });
  await until(() => expect(sent[0]).toMatchObject({ body: expect.stringContaining('recovered') }));
  expect(JSON.stringify(log.mock.calls)).toContain('notify.undelivered');
  expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE_SAMPLE');
});

it('masks both vendors before excerpting and suppresses raw provider errors', async () => {
  const { sent } = await start();
  const text = 'token=PRIVATE_SAMPLE Bearer SECOND_SAMPLE --password THIRD_SAMPLE https://user:FOURTH_SAMPLE@example.invalid';
  await hook('codex', 'stop', { ...cx, last_assistant_message: text });
  await until(() => expect(sent).toHaveLength(1));
  expect(d.sessions.get('hook:codex:id:cx')?.lastMessage).not.toContain('_SAMPLE');
  const path = join(home, 'transcript.jsonl');
  writeFileSync(path, JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: text }));
  await hook('antigravity', 'stop', { ...ag, terminationReason: 'NO_TOOL_CALL', transcriptPath: path });
  await until(() => expect(sent).toHaveLength(2));
  await hook('antigravity', 'stop', { ...ag, terminationReason: 'ERROR', error: text });
  await until(() => expect(sent).toHaveLength(3));
  expect(JSON.stringify(sent)).not.toContain('_SAMPLE');
  for (const msg of sent.slice(0, 2)) expect(msg).toMatchObject({ body: expect.stringContaining('token=***') });
  expect(sent[2].kind).toBe('text');
});

it('restricts masked synchronous Codex commands to local review', async () => {
  const { sent, click } = await start();
  const answer = hook('codex', 'permission-request', { ...cx, tool_input: { command: 'task --password PRIVATE_SAMPLE' } });
  await until(() => expect(sent).toHaveLength(1));
  const pending = d.sessions.get('hook:codex:id:cx')!.pending!;
  const card = sent[0] as Extract<OutgoingMessage, { kind: 'card' }>;
  click('approve:' + pending.requestId);
  expect(await answer).toBe('{}');
  expect(pending).toMatchObject({ localReview: true });
  expect(card.buttons!.map(b => b.id.split(':')[0]).sort()).toEqual(['deny', 'handback']);
  expect(JSON.stringify([pending, buildCard(card)])).not.toContain('PRIVATE_SAMPLE');
});

it('handles invalid content and distinguishes budget limits and neutral termination', async () => {
  const { sent } = await start();
  await hook('antigravity', 'stop', { ...ag, terminationReason: 'MAX_TOKEN_BUDGET_EXCEEDED' });
  await until(() => expect(sent[0]).toMatchObject({ kind: 'text', text: expect.stringContaining('MAX_TOKEN_BUDGET_EXCEEDED') }));
  await hook('antigravity', 'stop', { ...ag, terminationReason: 'UNKNOWN' });
  await until(() => expect(sent[1]).toMatchObject({ title: expect.stringContaining('Turn ended') }));
  await hook('codex', 'stop', { ...cx, last_assistant_message: {} });
  await until(() => expect(sent[2]).toMatchObject({ body: expect.stringContaining('Turn completed') }));
});

it('cancels silently, drops stale grace work and never revives an ended session', async () => {
  const { sent } = await start(30);
  await hook('antigravity', 'user-prompt-submit', { ...ag, invocationNum: 0 });
  expect(d.sessions.get('hook:antigravity:id:ag')?.status).toBe('active');
  await hook('antigravity', 'stop', { ...ag, terminationReason: 'USER_CANCELED' });
  expect(d.sessions.get('hook:antigravity:id:ag')?.status).toBe('idle');
  await hook('codex', 'user-prompt-submit', cx);
  await hook('codex', 'interrupt', cx);
  expect(d.sessions.get('hook:codex:id:cx')?.status).toBe('idle');
  await hook('codex', 'stop', cx);
  await hook('codex', 'session-end', cx);
  expect(d.sessions.get('hook:codex:id:cx')).toBeUndefined();
  expect(sent).toEqual([]);
});

it('rejects non-boolean IPC answers without consuming the pending request', async () => {
  const { sent } = await start();
  const p = hook('antigravity', 'permission-request', ag);
  await until(() => expect(sent).toHaveLength(1));
  const requestId = d.sessions.get('hook:antigravity:id:ag')!.pending!.requestId;
  const answer = (approved: unknown) => request({ kind: 'hook.permission.answer', requestId, approved: approved as boolean }, { socketPath: d.ipcSocketPath });
  for (const value of ['false', 'true', 1, 0, {}, [], null, undefined]) {
    expect.soft(await answer(value)).toMatchObject({ kind: 'error', message: expect.stringContaining('boolean') });
    expect.soft(d.permissionRouter.isPending(requestId)).toBe(true);
  }
  expect(await answer(false)).toEqual({ kind: 'ack' });
  expect(JSON.parse(await p).decision).toBe('deny');
});

it('keeps JSON types distinct in the final Feishu MCP preview', async () => {
  const { sent, click } = await start();
  const previews = new Set<string>();
  for (const dryRun of [false, 'false', 1, '1', null, 'null']) {
    const index = sent.length;
    const args = { ServerName: 'demo', ToolName: 'run', Arguments: { dryRun } };
    const p = hook('antigravity', 'permission-request', { ...ag, toolCall: { name: 'call_mcp_tool', args } });
    await until(() => expect(sent[index]?.kind).toBe('card'));
    const card = sent[index] as Extract<OutgoingMessage, { kind: 'card' }>;
    click(card.buttons!.find(b => b.id.startsWith('approve:'))!.id);
    expect(JSON.parse(await p).decision).toBe('auto_approve');
    previews.add(JSON.stringify(buildCard({ ...card, buttons: [] })));
  }
  expect(previews.size).toBe(6);
});

it('shows the command working directory in the final Feishu card', async () => {
  const { sent, click } = await start();
  for (const Cwd of ['/project/one', '/project/two', undefined]) {
    const index = sent.length;
    const p = hook('antigravity', 'permission-request', { ...ag, toolCall: { ...ag.toolCall, args: { CommandLine: 'pwd', Cwd } } });
    await until(() => expect(sent[index]?.kind).toBe('card'));
    const card = sent[index] as Extract<OutgoingMessage, { kind: 'card' }>;
    click(card.buttons!.find(b => b.id.startsWith('approve:'))!.id);
    expect(JSON.parse(await p).decision).toBe('auto_approve');
    expect(JSON.stringify(buildCard(card))).toContain(Cwd ?? '/project');
  }
});

it.each([
  ['write_file', { Path: '/project/x', Content: 'x'.repeat(801) }],
  ['edit_file', { Path: '/project/x', Target: 'x'.repeat(1500), Replacement: 'VISIBLE_CHANGE' }],
  ['call_mcp_tool', { ServerName: 'demo', ToolName: 'run', Arguments: { text: 'a'.repeat(121) } }],
  ['call_mcp_tool', { ServerName: 'demo', ToolName: 'run', Arguments: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [i, i])) }],
  ['call_mcp_tool', { ServerName: 'demo', ToolName: 'run', Arguments: { password: 'PRIVATE_SAMPLE' } }],
  ['run_command', { CommandLine: 'pwd', Cwd: '/one', cwd: '/two' }],
  ['run_command', { CommandLine: 'echo token=PRIVATE_SAMPLE' }],
  ['edit_file', { Path: '/project/x', Edits: [{ Target: 'old' }] }],
  ['multi_replace_file_content', { TargetFile: '/project/x', ReplacementChunks: [] }],
  ['multi_replace_file_content', { TargetFile: '/project/x', ReplacementChunks: [{ TargetContent: 'old', ReplacementContent: 'token="hidden PRIVATE_SAMPLE"' }] }],
  ['call_mcp_tool', { ServerName: 'demo', ToolName: 'run', Arguments: { params: { token: ['PRIVATE_SAMPLE'] } } }],
  ['call_mcp_tool', { ServerName: 'demo', ToolName: 'run', Arguments: { params: { 'Bearer PRIVATE_SAMPLE': 'value' } } }],
  ['call_mcp_tool', { ServerName: 'demo', ToolName: 'run', Arguments: { params: [{ 'token=PRIVATE_SAMPLE': 'value' }] } }],
  ['run_command', { CommandLine: 'task --password "a PRIVATE_SAMPLE"' }],
  ['run_command', { CommandLine: 'task https://user:PRIVATE_SAMPLE@example.invalid' }],
  ['run_command', { CommandLine: 'pwd', Cwd: 'relative' }],
  ['run_command', { CommandLine: 'pwd', UnrecognizedParameter: 'different action' }],
  ['write_file', { Path: 'relative', Content: 'text' }],
] as const)('requires local review of incomplete %s and never approves a stale action', async (name, args) => {
  const { sent, click, adapter } = await start();
  const edits = vi.spyOn(adapter, 'edit');
  const p = hook('antigravity', 'permission-request', { ...ag, toolCall: { name, args } });
  await until(() => expect(sent[0]?.kind).toBe('card'));
  const card = sent[0] as Extract<OutgoingMessage, { kind: 'card' }>;
  const pending = d.sessions.get('hook:antigravity:id:ag')!.pending!;
  const json = JSON.stringify(buildCard(card));
  click('approve:' + pending.requestId);
  const result = JSON.parse(await p);
  expect.soft(result.decision).toBe('ask');
  expect.soft(pending).toMatchObject({ localReview: true });
  expect.soft(card.buttons!.map(b => b.id.split(':')[0]).sort()).toEqual(['deny', 'handback']);
  expect.soft(json).toContain('Review locally');
  expect.soft(json).not.toContain('PRIVATE_SAMPLE');
  expect.soft(JSON.stringify(pending)).not.toContain('PRIVATE_SAMPLE');
  if ('Replacement' in args) expect.soft(json).toContain('VISIBLE_CHANGE');
  expect(edits.mock.calls.at(-1)?.[1]).toMatchObject({ title: expect.stringContaining('Handed back') });
});

it.each([
  ['edit_file', { Path: '/project/x', Edits: [{ Target: 'first', Replacement: 'second' }, { Target: 'third', Replacement: 'fourth' }] }],
  ['multi_replace_file_content', { TargetFile: '/project/x', ReplacementChunks: [{ TargetContent: 'first', ReplacementContent: 'second', StartLine: 1, EndLine: 2 }, { TargetContent: 'third', ReplacementContent: 'fourth' }] }],
] as const)('previews every change before approving %s', async (name, args) => {
  const { sent, click } = await start();
  const p = hook('antigravity', 'permission-request', { ...ag, toolCall: { name, args } });
  await until(() => expect(sent[0]?.kind).toBe('card'));
  const card = sent[0] as Extract<OutgoingMessage, { kind: 'card' }>;
  click(card.buttons!.find(b => b.id.startsWith('approve:'))!.id);
  expect(JSON.parse(await p).decision).toBe('auto_approve');
  const json = JSON.stringify(buildCard(card));
  for (const s of ['/project/x', 'first', 'second', 'third', 'fourth']) expect(json).toContain(s);
  if ('ReplacementChunks' in args) expect(json).toContain('StartLine');
});

it('keeps denial available and never grants trust or session access through incomplete cards', async () => {
  const { sent, click } = await start();
  for (const action of ['pause', 'allowtool', 'deny']) {
    const p = hook('antigravity', 'permission-request', {
      ...ag, toolCall: { name: 'write_file', args: { Path: '/project/x', Content: 'x'.repeat(801) } },
    });
    await until(() => expect(d.permissionRouter.pendingCount()).toBe(1));
    const rid = d.sessions.get('hook:antigravity:id:ag')!.pending!.requestId;
    click(action + ':' + rid);
    expect(JSON.parse(await p).decision).toBe(action === 'deny' ? 'deny' : 'ask');
  }
  const p = hook('antigravity', 'permission-request', {
    ...ag, toolCall: { name: 'write_file', args: { Path: '/project/x', Content: 'x'.repeat(800) } },
  });
  await until(() => expect(d.permissionRouter.pendingCount()).toBe(1));
  const last = sent.at(-1) as Extract<OutgoingMessage, { kind: 'card' }>;
  click(last.buttons!.find(b => b.id.startsWith('approve:'))!.id);
  expect(JSON.parse(await p).decision).toBe('auto_approve');
});

it('keeps a missing session local and does not turn an IPC approval into a grant', async () => {
  const { sent } = await start();
  const p = hook('antigravity', 'permission-request', { ...ag, conversationId: '' });
  await until(() => expect(sent[0]?.kind).toBe('card'));
  const card = sent[0] as Extract<OutgoingMessage, { kind: 'card' }>;
  expect(card.buttons!.map(b => b.id.split(':')[0]).sort()).toEqual(['deny', 'handback']);
  const requestId = card.buttons![0].id.split(':')[1];
  await request({ kind: 'hook.permission.answer', requestId, approved: true }, { socketPath: d.ipcSocketPath });
  expect(JSON.parse(await p).decision).toBe('ask');
});

it('retires pidless vendor sessions after inactivity without reaping unrelated sessions', async () => {
  await start();
  await hook('antigravity', 'session-start', ag);
  expect(d.sessions.get('hook:antigravity:id:ag')).toBeDefined();
  await request({ kind: 'hook.event', event: { event: 'session-start', cwd: '/project', sessionId: 'cc' } }, { socketPath: d.ipcSocketPath });
  const now = Date.now;
  vi.spyOn(Date, 'now').mockImplementation(() => now() + 25 * 3600_000);
  await until(() => expect(d.sessions.get('hook:antigravity:id:ag')).toBeUndefined());
  expect(d.sessions.get('cc')).toBeDefined();
});

it('isolates grants and keeps a concurrent tool result from answering a synchronous request', async () => {
  const { click, sent } = await start();
  const p = hook('antigravity', 'permission-request', ag);
  await until(() => expect(sent).toHaveLength(1));
  await hook('antigravity', 'post-tool-use', { ...ag, toolCall: { ...ag.toolCall, id: 'B' } });
  expect(d.permissionRouter.pendingCount()).toBe(1);
  const one = sent[0] as Extract<OutgoingMessage, { kind: 'card' }>;
  click(one.buttons!.find(b => b.id.startsWith('allowtool:'))!.id);
  expect(JSON.parse(await p)).toEqual({ decision: 'auto_approve' });
  expect(JSON.parse(await hook('antigravity', 'permission-request', ag))).toEqual({ decision: 'allow' });
  const q = hook('codex', 'permission-request', { ...cx, session_id: 'ag' });
  await until(() => expect(sent.some(m => m.kind === 'card' && m.title?.includes('[Codex]'))).toBe(true));
  const card = sent.at(-1) as Extract<OutgoingMessage, { kind: 'card' }>;
  click(card.buttons!.find(b => b.id.startsWith('handback:'))!.id);
  expect(await q).toBe('{}');
  await request({ kind: 'daemon.set', key: 'trust', enabled: false }, { socketPath: d.ipcSocketPath });
  const after = hook('antigravity', 'permission-request', ag);
  await until(() => expect(d.permissionRouter.pendingCount()).toBe(1));
  await hook('antigravity', 'stop', { ...ag, terminationReason: 'USER_CANCELED' });
  expect(JSON.parse(await after).decision).toBe('ask');
  expect(d.permissionRouter.pendingCount()).toBe(0);
});

it.each([false, true])('retries only the closed Feishu card after denial (late delivery: %s)', async (late) => {
  const { adapter, click, sent } = await start();
  let deliver!: (value: { messageId: string }) => void;
  const send = vi.spyOn(adapter, 'send');
  if (late) send.mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
  const edit = vi.spyOn(adapter, 'edit').mockRejectedValueOnce({ code: 'ECONNRESET' });
  const pending = hook('codex', 'permission-request', cx);
  await until(() => expect(send).toHaveBeenCalledOnce());
  const requestId = d.sessions.get('hook:codex:id:cx')!.pending!.requestId;
  await request({ kind: 'hook.permission.answer', requestId, approved: false }, { socketPath: d.ipcSocketPath });
  expect(JSON.parse(await pending).hookSpecificOutput.decision.behavior).toBe('deny');
  if (late) deliver({ messageId: 'late' });
  await until(() => expect(edit).toHaveBeenCalledTimes(2));
  expect(edit.mock.calls[1]).toEqual(edit.mock.calls[0]);
  expect(edit.mock.calls[1][1]).toMatchObject({ title: expect.stringContaining(late ? 'Closed' : 'Denied') });
  expect(edit.mock.calls[1][1]).not.toHaveProperty('buttons');
  expect(send).toHaveBeenCalledOnce();
  click('approve:' + requestId);
  await until(() => expect(sent.at(-1)).toMatchObject({ kind: 'text', text: expect.stringContaining('no longer active') }));
  expect(d.permissionRouter.pendingCount()).toBe(0);
});

it.each([[503, 3], [403, 1]])('bounds Feishu settlement attempts for HTTP %i and logs no payload', async (status, attempts) => {
  const { adapter, sent, click } = await start();
  const log = vi.spyOn(console, 'log');
  const edit = vi.spyOn(adapter, 'edit').mockRejectedValue({ response: { status, data: 'PRIVATE_SAMPLE' } });
  const pending = hook('codex', 'permission-request', cx);
  await until(() => expect(sent).toHaveLength(1));
  click('handback:' + d.sessions.get('hook:codex:id:cx')!.pending!.requestId);
  expect(await pending).toBe('{}');
  await until(() => expect(JSON.stringify(log.mock.calls)).toContain('permission.card.edit.failed'));
  expect(edit).toHaveBeenCalledTimes(attempts);
  expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE_SAMPLE');
});

it('hands back when Feishu returns no message id and no other answer path exists', async () => {
  const { adapter } = await start();
  vi.spyOn(adapter, 'send').mockResolvedValue({ messageId: '' });
  expect(JSON.parse(await hook('antigravity', 'permission-request', ag)).decision).toBe('ask');
});

it('keeps simultaneous requests with the same session id independent across vendors', async () => {
  const { sent, click } = await start();
  const pending = hook('antigravity', 'permission-request', ag);
  await until(() => expect(sent).toHaveLength(1));
  await hook('codex', 'stop', { ...cx, session_id: ag.conversationId });
  const held = d.permissionRouter.heldSyncCount();
  const card = sent[0] as Extract<OutgoingMessage, { kind: 'card' }>;
  click(card.buttons!.find(b => b.id.startsWith('approve:'))!.id);
  const reply = await pending;
  expect(held).toBe(1);
  expect(JSON.parse(reply).decision).toBe('auto_approve');
});

it('reports missing text delivery ids as failed notifications', async () => {
  const { adapter } = await start();
  const log = vi.spyOn(console, 'log');
  vi.spyOn(adapter, 'send').mockResolvedValue({ messageId: '' });
  await hook('antigravity', 'stop', { ...ag, terminationReason: 'ERROR' });
  await until(() => expect(JSON.stringify(log.mock.calls)).toContain('notify.undelivered'));
});

it('offers handback and denial for an incomplete MCP identity', async () => {
  const { click, sent } = await start();
  const pending = hook('antigravity', 'permission-request', { ...ag, toolCall: { name: 'call_mcp_tool', args: { ServerName: 'demo' } } });
  await until(() => expect(sent).toHaveLength(1));
  const card = sent[0] as Extract<OutgoingMessage, { kind: 'card' }>;
  expect(card.buttons!.map(b => b.id.split(':')[0]).sort()).toEqual(['deny', 'handback']);
  click(card.buttons!.find(b => b.id.startsWith('handback:'))!.id);
  expect(JSON.parse(await pending).decision).toBe('ask');
});

it('redacts quoted assignments, standalone key prefixes and bearer headers before trimming', async () => {
  const { sent } = await start();
  const text = 'password="two word_SAMPLE" ' + 'sk-' + 'demo_SAMPLE'.repeat(3) + ' Authorization: Bearer hidden_SAMPLE';
  await hook('codex', 'stop', { ...cx, last_assistant_message: text });
  await until(() => expect(sent).toHaveLength(1));
  expect(JSON.stringify(sent)).not.toContain('_SAMPLE');
});

it('only auto-approves explicitly approved, identified Antigravity calls', async () => {
  const { click, sent } = await start();
  const command = '/bin/date -u +TLIVE-%s';
  const approve = async (name: string, args: object, action: string) => {
    const index = sent.length;
    const p = hook('antigravity', 'permission-request', { ...ag, toolCall: { id: 'op', name, args } });
    await until(() => expect(sent[index]?.kind).toBe('card'));
    const card = sent[index] as Extract<OutgoingMessage, { kind: 'card' }>;
    click(card.buttons!.find(b => b.id.startsWith(action + ':'))!.id);
    return JSON.parse(await p);
  };
  const args = { CommandLine: command };
  expect(await approve('run_command', args, 'approve')).toEqual({ decision: 'auto_approve' });
  expect(await approve('run_command', args, 'deny')).toEqual({ decision: 'deny', reason: 'Denied via tlive' });
  expect(await approve('run_command', args, 'handback')).toEqual({ decision: 'ask' });
  expect(await approve('call_mcp_tool', { ToolName: 'run', ServerName: 'demo' }, 'approve')).toEqual({ decision: 'auto_approve' });
  expect(await approve('write_file', { Path: '/repo/test', Content: 'hello' }, 'approve')).toEqual({ decision: 'auto_approve' });
  expect(await approve('run_command', { ...args, cmd: 'pwd' }, 'handback')).toEqual({ decision: 'ask' });
});

it('keeps native Antigravity checks on automatic decisions', async () => {
  const { sent } = await start();
  for (const key of ['safe', 'trust'] as const) {
    await request({ kind: 'daemon.set', key, enabled: true }, { socketPath: d.ipcSocketPath });
    expect(JSON.parse(await hook('antigravity', 'permission-request', ag))).toEqual({ decision: 'allow' });
    await request({ kind: 'daemon.set', key, enabled: false }, { socketPath: d.ipcSocketPath });
  }
  expect(sent).toEqual([]);
});

// 走真实 hook、守护进程和两个本地 socket，只替代 Orca 与飞书服务器。
async function nativeHost() {
  const im = await start(0, true);
  const edits = vi.spyOn(im.adapter, 'edit');
  const id = randomUUID(), runtimeId = randomUUID(), authToken = randomUUID();
  const endpoint = join(home, 'orca.sock');
  const writes: any[] = [];
  const fixture = {
    rows: [] as any[], refuse: false, stopBeforeReply: false, refusalReason: 'stale', reads: 0, fence: 4, provider: 'cx', switchOnReceipt: false,
    working: true, waiting: false, queued: [] as object[], dispatch: 'accepted',
    onPage: undefined as (() => void) | undefined, olderReads: 0, tails: 0, versioned: true,
    submissions: [] as any[],
    work(count: number) {
      for (let i = 0; i < count; i++) {
        this.rows.push({ itemId: 'work-' + this.rows.length, revision: 1, body: { kind: 'tool-call', name: 'shell' } });
      }
    },
    reply(text: string, dispatchState = 'accepted') {
      this.rows.push({ itemId: 'orca:reply', revision: 0,
        body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text }] } });
      this.submissions.push({ clientMessageId: 'reply', fence: this.fence, dispatchState });
    },
    asyncQuestion(number = 1) {
      this.waiting = true;
      this.rows.push({ itemId: 'async-' + number, revision: 1, body: { kind: 'message', role: 'assistant',
        blocks: [{ type: 'text', text: 'Pick a direction' }, { type: 'tool-call', name: 'request_user_input_async',
          callId: 'call-' + number, input: { questions: [{ title: 'Pick a direction', options: ['East', 'West'] }] } }] } });
    },
    show(itemId: string, body: object = {}) {
      this.rows.push({ itemId, revision: 2, body: {
        kind: 'approval', title: 'Run a command?', detail: 'date', resolution: { state: 'pending' },
        options: [{ id: 'yes', intent: 'allow_once' }, { id: 'all', intent: 'allow_always' }, { id: 'no', intent: 'reject_once' }], ...body,
      } });
    },
  };
  const server = createServer(socket => {
    let buf = '';
    socket.setEncoding('utf8').on('data', chunk => {
      buf += chunk;
      if (!buf.includes('\n')) return;
      const req = JSON.parse(buf);
      expect(req.authToken).toBe(authToken);
      const p = req.params;
      let result;
      if (req.method === 'agentSession.history') {
        expect(p.sessionId).toBe(id);
        fixture.reads++;
        if (p.direction === 'before') {
          fixture.olderReads++;
          const change = fixture.onPage;
          fixture.onPage = undefined;
          change?.();
        } else fixture.tails++;
        const end = p.direction === 'before' ? p.cursor.sequence - 1 : fixture.rows.length;
        const start = Math.max(0, end - p.limit);
        const items = fixture.rows.slice(start, end).map((row, i) => ({ ...row, sequence: start + i + 1 }));
        // Orca 将已有消息的回执放在消息所在页，尚无正文的回执留在尾页。
        const submissions = fixture.submissions.filter(s => {
          const index = fixture.rows.findIndex(row => row.itemId === 'orca:' + s.clientMessageId);
          return index < 0 ? p.direction === 'tail' : index >= start && index < end;
        });
        result = { ok: true, providerSession: { key: 'session_id', id: fixture.provider },
          page: { sessionId: id, epoch: 'run', fence: fixture.fence, working: fixture.working, submissions, queuedMessages: fixture.queued,
          liveCursor: fixture.versioned ? { epoch: 'run', sequence: fixture.rows.length } : undefined,
          hasOlder: start > 0, window: { nextCursor: { epoch: 'run', sequence: start + 1 } }, items,
          actionablePromptIds: fixture.rows.filter(row => row.body.resolution?.state === 'pending').map(row => row.itemId) } };
      } else if (req.method === 'agent.list') {
        expect(p.state).toBe('waiting');
        result = { agents: fixture.waiting ? [{ orcaSessionId: id, kind: 'chat', agent: 'codex', state: 'waiting' }] : [] };
      } else if (req.method === 'agentSession.send') {
        writes.push(req);
        if (fixture.dispatch === 'disconnect') return socket.destroy();
        const clientMessageId = p.envelope.clientOperationId;
        if (fixture.dispatch === 'forwarded') {
          fixture.waiting = false;
          fixture.reply(p.body.blocks[0].text);
          const submission = fixture.submissions[0];
          submission.queuedMessageId = clientMessageId;
          result = { ok: true, value: { clientMessageId: submission.clientMessageId, submission } };
        } else {
          result = { ok: true, value: { clientMessageId, submission: {
            clientMessageId, dispatchState: fixture.dispatch, fence: fixture.fence,
          } } };
        }
      } else if (req.method === 'agentSession.item') {
        const index = fixture.rows.findIndex(row => row.itemId === p.itemId);
        result = { item: index < 0 ? null : { ...fixture.rows[index], sequence: index + 1 } };
        if (fixture.switchOnReceipt && result.item?.body.resolution?.state === 'resolved') fixture.fence++;
      } else {
        writes.push(req);
        const row = fixture.rows.find(row => row.itemId === p.itemId);
        expect(p.envelope).toMatchObject({ sessionId: id, expectedRuntimeFence: 4 });
        expect(p.expectedRevision).toBe(row.revision);
        if (fixture.stopBeforeReply) {
          row.revision++;
          row.body.resolution = { state: 'resolved', selectedOptionId: 'cancel' };
        } else fixture.rows = fixture.rows.filter(x => x !== row);
        result = fixture.refuse ? { ok: false, refusal: { reason: fixture.refusalReason } } :
          { ok: true, value: { itemId: p.itemId, revision: 3, resolution: { state: 'resolved', selectedOptionId: p.optionId, answers: p.answers } } };
      }
      socket.end(JSON.stringify({ id: req.id, ok: true, result, _meta: { runtimeId } }) + '\n');
    });
  });
  await new Promise<void>((resolve,reject) => server.on('error', reject).listen(endpoint,resolve));
  writeFileSync(join(home, 'orca-runtime.json'), JSON.stringify({ authToken, runtimeId, transports: [{ kind: 'unix', endpoint }] }), { mode: 0o600 });
  const pick = (action: string, index = 0) => {
    const card = im.sent[index] as Extract<OutgoingMessage, {kind:'card'}>;
    im.click(card.buttons!.find(b => b.id.startsWith(action + ':'))!.id);
  };
  return { ...im, edits, id, writes, fixture, pick, close: () => server.close() };
}

describe.skipIf(process.platform === 'win32')('Orca native prompts', () => {
  // 来自 Orca Codex Ask 模式的命令审批。cancel 没有 reject_once 语义。
  const codexCommand = {
    title: 'Run a command?', detail: "/bin/zsh -lc '/bin/date -u'",
    options: [{ id: 'accept', label: 'Allow', intent: 'allow_once' }, { id: 'cancel', label: 'Stop' }],
  };

  it('keeps a handed-back ID local across missing polls and still offers a new approval', async () => {
    const { id, fixture, sent, pick, writes, close } = await nativeHost();
    try {
      fixture.provider = 'ag';
      fixture.show('A');
      await hook('antigravity', 'permission-request', ag, id);
      await until(() => expect(sent).toHaveLength(1));
      pick('handback');
      await until(() => expect(d.permissionRouter.pendingCount()).toBe(0));
      const [first] = fixture.rows;
      fixture.rows = [];
      const reads = fixture.reads;
      await until(() => expect(fixture.reads).toBeGreaterThanOrEqual(reads + 3));
      await new Promise(resolve => setTimeout(resolve, 100));
      fixture.rows.push(first);
      fixture.show('B', { detail: 'new command' });
      await until(() => expect(sent.some(m => m.kind === 'card' && m.body.includes('new command'))).toBe(true));
      expect(sent.filter(m => m.kind === 'card')).toHaveLength(2);
      expect(d.permissionRouter.pendingCount()).toBe(1);
      expect(writes).toEqual([]);
    } finally { close(); }
  }, 10000);

  it.each(['revision', 'waiting', 'pending'] as const)(
    'keeps a claimed async call closed across %s changes but offers a new call', async change => {
      const { id, fixture, sent, edits, pick, writes, close } = await nativeHost();
      try {
        fixture.asyncQuestion();
        await hook('codex', 'user-prompt-submit', cx, id);
        await until(() => expect(sent).toHaveLength(1));
        if (change === 'pending') fixture.dispatch = 'pending';
        pick('ask');
        await until(() => expect(writes).toHaveLength(1));
        if (change !== 'pending') await until(() => expect(edits).toHaveBeenCalledOnce());
        if (change === 'waiting') {
          fixture.waiting = false;
          const reads = fixture.reads;
          await until(() => expect(fixture.reads).toBeGreaterThan(reads + 1));
          fixture.waiting = true;
        } else fixture.rows[0].revision++;
        await until(() => expect(edits).toHaveBeenCalledOnce());
        const reads = fixture.reads;
        await until(() => expect(fixture.reads).toBeGreaterThan(reads + 1));
        expect(sent).toHaveLength(1);
        expect(d.permissionRouter.pendingCount()).toBe(0);
        fixture.reply('Next');
        fixture.asyncQuestion();
        fixture.rows.at(-1).itemId = 'async-2';
        fixture.rows.at(-1).body.blocks[1].callId = 'call-2';
        await until(() => expect(sent).toHaveLength(2));
        expect(d.permissionRouter.pendingCount()).toBe(1);
        expect(writes).toHaveLength(1);
      } finally { close(); }
    }, 12000);

  it.each(['unchanged', 'edited'] as const)(
    'keeps the original async card usable only for %s choices after a polled revision', async change => {
      const { id, fixture, sent, edits, pick, writes, close } = await nativeHost();
      try {
        fixture.asyncQuestion();
        await hook('codex', 'user-prompt-submit', cx, id);
        await until(() => expect(sent).toHaveLength(1));
        fixture.rows[0].revision++;
        if (change === 'edited') fixture.rows[0].body.blocks[1].input.questions[0].options[0] = 'North';
        const reads = fixture.reads;
        await until(() => expect(fixture.reads).toBeGreaterThan(reads + 1));
        expect(sent.filter(m => m.kind === 'card')).toHaveLength(1);
        expect(d.permissionRouter.pendingCount()).toBe(change === 'edited' ? 0 : 1);
        pick('ask');
        await until(() => expect(edits).toHaveBeenCalledOnce());
        if (change === 'edited') expect(writes).toEqual([]);
        else {
          expect(writes).toHaveLength(1);
          expect(writes[0].params.body.blocks[0].text).toContain('East');
        }
      } finally { close(); }
    }, 10000);

  it.each(['title', 'agent', 'revision', 'fence'] as const)(
    'rejects a direct local approval with an inconsistent %s', async change => {
      const { id, fixture, sent, edits, writes, close } = await nativeHost();
      try {
        fixture.provider = 'ag';
        fixture.show('A');
        await hook('antigravity', 'permission-request', ag, id);
        await until(() => expect(sent).toHaveLength(1));
        const [row] = fixture.rows;
        if (change === 'title') row.body.title = 'changed command';
        if (change === 'agent') row.agentId = 'other';
        if (change === 'fence') fixture.switchOnReceipt = true;
        if (change !== 'revision') row.revision++;
        row.body.resolution = { state: 'resolved', selectedOptionId: 'yes' };
        await until(() => expect(edits).toHaveBeenCalledOnce());
        expect(edits.mock.calls[0][1].title).toMatch(/^(Closed in Orca|Sync ended)/);
        expect(writes).toEqual([]);
      } finally { close(); }
    });

  it.each(['approval', 'question'] as const)('revokes an Antigravity %s on Stop before reading its result', async kind => {
    const { id, fixture, sent, edits, pick, writes, close } = await nativeHost();
    try {
      fixture.provider = 'ag';
      fixture.show('A', kind === 'approval' ? {} : { kind, question: 'Direction?',
        options: [{ id: 'yes', label: 'East' }, { id: 'no', label: 'West' }] });
      await hook('antigravity', 'permission-request', ag, id);
      await until(() => expect(sent).toHaveLength(1));
      await hook('antigravity', 'stop', { ...ag, terminationReason: 'NO_TOOL_CALL' }, id);
      expect(d.permissionRouter.pendingCount()).toBe(0);
      pick(kind === 'approval' ? 'approve' : 'ask');
      fixture.rows[0].revision++;
      fixture.rows[0].body.resolution = { state: 'resolved', selectedOptionId: 'yes' };
      await until(() => expect(edits).toHaveBeenCalledOnce());
      const card = edits.mock.calls[0][1];
      expect(card.title).toMatch(kind === 'approval' ? /^Allowed in Orca ·/ : /^Answered in Orca ·/);
      if (kind === 'question') expect(card.body).toContain('> Answered: East');
      expect(writes).toEqual([]);
    } finally { close(); }
  });

  it('revokes a missing direct approval while waiting for a delayed result', async () => {
    const { id, fixture, sent, edits, writes, close } = await nativeHost();
    try {
      fixture.provider = 'ag';
      fixture.show('A');
      await hook('antigravity', 'permission-request', ag, id);
      await until(() => expect(sent).toHaveLength(1));
      const [row] = fixture.rows;
      fixture.rows = [];
      await until(() => expect(d.permissionRouter.pendingCount()).toBe(0));
      await new Promise(resolve => setTimeout(resolve, 100));
      row.revision++;
      row.body.resolution = { state: 'resolved', selectedOptionId: 'yes' };
      fixture.rows = [row];
      await until(() => expect(edits).toHaveBeenCalledOnce());
      expect(edits.mock.calls[0][1].title).toMatch(/^Allowed in Orca ·/);
      expect(writes).toEqual([]);
    } finally { close(); }
  });

  it('shows a local Codex stop when a late Feishu approval claims the card first', async () => {
    const { id, fixture, sent, pick, edits, writes, close } = await nativeHost();
    try {
      fixture.show('A', codexCommand);
      await hook('codex', 'permission-request', cx, id);
      await until(() => expect(sent).toHaveLength(1));
      fixture.rows[0].revision++;
      fixture.rows[0].body.resolution = { state: 'resolved', selectedOptionId: 'cancel' };
      pick('approve');
      await until(() => expect(edits).toHaveBeenCalledOnce());
      expect(edits.mock.calls[0][1].title).toMatch(/^Turn stopped in Orca ·/);
      expect(d.permissionRouter.pendingCount()).toBe(0);
      expect(writes).toEqual([]);
    } finally { close(); }
  });

  it.each(['stale', 'other refusal', 'changed fence'] as const)(
    'checks a local Codex stop between preflight and response only for a stale refusal: %s', async scenario => {
      const { id, fixture, sent, pick, edits, writes, close } = await nativeHost();
      try {
        fixture.show('A', codexCommand);
        fixture.refuse = true;
        fixture.stopBeforeReply = true;
        if (scenario === 'other refusal') fixture.refusalReason = 'forbidden';
        if (scenario === 'changed fence') fixture.switchOnReceipt = true;
        await hook('codex', 'permission-request', cx, id);
        await until(() => expect(sent).toHaveLength(1));
        pick('approve');
        await until(() => expect(edits).toHaveBeenCalledOnce());
        expect(edits.mock.calls[0][1].title).toMatch(scenario === 'stale' ? /^Turn stopped in Orca ·/ : /^Not confirmed ·/);
        expect(d.permissionRouter.pendingCount()).toBe(0);
        expect(writes.map(w => w.params.optionId)).toEqual(['accept']);
      } finally { close(); }
    });

  it.each([['approve', 'accept', 'Allowed'], ['stopturn', 'cancel', 'Turn stopped']] as const)(
    'routes Codex Ask %s once and never treats a denial as a stop', async (action, optionId, label) => {
      const { id, fixture, edits, sent, pick, writes, close, click } = await nativeHost();
      try {
        fixture.show('A', codexCommand);
        await hook('codex', 'permission-request', cx, id);
        await until(() => expect(sent).toHaveLength(1));
        const rid = d.sessions.get('hook:codex:id:cx')!.pending!.requestId;
        expect(sent[0]).toMatchObject({ body: expect.stringContaining(codexCommand.detail), buttons: [
          { id: 'approve:' + rid, label: 'Allow once' },
          { id: 'stopturn:' + rid, label: 'Stop turn' },
          { id: 'handback:' + rid, label: 'Answer in Orca' },
        ] });
        click('deny:' + rid);
        expect(d.permissionRouter.answer(rid, false, 'try something else')).toBe(false);
        expect(d.permissionRouter.isPending(rid)).toBe(true);
        pick(action);
        pick(action === 'approve' ? 'stopturn' : 'approve');
        await until(() => expect(edits).toHaveBeenCalledOnce());
        expect(writes).toHaveLength(1);
        expect(writes[0]).toMatchObject({ method: 'agentSession.respondToApproval',
          params: { itemId: 'A', expectedRevision: 2, optionId } });
        expect(edits.mock.calls[0][0]).toBe('1');
        expect(edits.mock.calls[0][1].title?.startsWith(label + ' · ')).toBe(true);
        expect(edits.mock.calls[0][1].buttons).toBeUndefined();
        expect(d.permissionRouter.pendingCount()).toBe(0);
      } finally { close(); }
    });

  it.each([['accept', 'Allowed'], ['cancel', 'Turn stopped']] as const)(
    'updates the Codex Ask card after handback and local %s', async (selectedOptionId, label) => {
      const { id, fixture, edits, sent, pick, writes, close } = await nativeHost();
      try {
        fixture.show('A', codexCommand);
        await hook('codex', 'permission-request', cx, id);
        await until(() => expect(sent).toHaveLength(1));
        pick('handback');
        await until(() => expect(edits).toHaveBeenCalledOnce());
        expect(edits.mock.calls[0][1].title).toMatch(/^Answer in Orca ·/);
        expect(edits.mock.calls[0][1].buttons).toBeUndefined();
        pick('stopturn');
        await until(() => expect(sent.at(-1)).toMatchObject({ kind: 'text', text: STALE_CARD_NOTICE }));
        fixture.rows[0].body.resolution = { state: 'resolved', selectedOptionId };
        fixture.rows[0].revision++;
        await until(() => expect(edits).toHaveBeenCalledTimes(2));
        expect(edits.mock.calls[1][0]).toBe('1');
        expect(edits.mock.calls[1][1].title?.startsWith(label + ' in Orca · ')).toBe(true);
        expect(edits.mock.calls[1][1].buttons).toBeUndefined();
        expect(writes).toEqual([]);
      } finally { close(); }
    });

  it.each(['codex', 'antigravity'] as const)('rejects stopturn on ordinary %s approvals and ignores lookalikes', async vendor => {
    const { id, fixture, edits, sent, writes, click, pick, close } = await nativeHost();
    try {
      fixture.provider = vendor === 'codex' ? 'cx' : 'ag';
      if (vendor === 'antigravity') fixture.show('wrong-vendor', codexCommand);
      fixture.show('plan', { ...codexCommand, title: 'Approve plan?' });
      fixture.show('subject', { ...codexCommand, subject: { kind: 'plan' } });
      fixture.show('person', { ...codexCommand, personOnly: true });
      fixture.show('other', { ...codexCommand, options: [codexCommand.options[0], { id: 'cancel', label: 'Cancel' }] });
      fixture.show('extra', { ...codexCommand, options: [...codexCommand.options, { id: 'more' }] });
      fixture.show('mask', { ...codexCommand, detail: 'token=PRIVATE_SAMPLE' });
      fixture.show('deny');
      await hook(vendor, 'permission-request', vendor === 'codex' ? cx : ag, id);
      await until(() => expect(sent).toHaveLength(1));
      const rid = (sent[0] as Extract<OutgoingMessage, {kind:'card'}>).buttons![0].id.split(':')[1];
      click('stopturn:' + rid);
      await until(() => expect(sent.at(-1)).toMatchObject({ kind: 'text', text: STALE_CARD_NOTICE }));
      expect(d.permissionRouter.isPending(rid)).toBe(true);
      pick('deny');
      await until(() => expect(edits).toHaveBeenCalledOnce());
      expect(writes.map(w => w.params.optionId)).toEqual(['no']);
      expect(edits.mock.calls[0][1].title).toMatch(/^Denied ·/);
    } finally { close(); }
  });

  it.each(['handed back', 'still held'] as const)(
    'finishes the original Codex command after interrupt while %s', async state => {
      const { id, fixture, edits, sent, pick, writes, close } = await nativeHost();
      try {
        fixture.show('A', codexCommand);
        await hook('codex', 'permission-request', cx, id);
        await until(() => expect(sent).toHaveLength(1));
        const handedBack = state === 'handed back';
        if (handedBack) {
          pick('handback');
          await until(() => expect(edits).toHaveBeenCalledOnce());
          expect(edits.mock.calls[0][1].title).toMatch(/^Answer in Orca ·/);
        }
        // 真机点击 Stop 会先触发 interrupt → hook.cancel，并非正常的 stop 钩子。
        await hook('codex', 'interrupt', cx, id);
        expect(d.permissionRouter.pendingCount()).toBe(0);
        pick('approve');
        pick('stopturn');
        await until(() => expect(sent.at(-1)).toMatchObject({ kind: 'text', text: STALE_CARD_NOTICE }));
        expect(edits.mock.calls.some(([, card]) => card.title.startsWith('Turn stopped'))).toBe(false);
        fixture.rows[0].revision++;
        fixture.rows[0].body.resolution = { state: 'resolved', selectedOptionId: 'cancel' };
        await until(() => expect(edits.mock.calls.at(-1)?.[1].title).toMatch(/^Turn stopped in Orca ·/));
        expect(edits.mock.calls.at(-1)?.[0]).toBe('1');
        expect(edits.mock.calls.at(-1)?.[1].buttons).toBeUndefined();
        expect(edits).toHaveBeenCalledTimes(handedBack ? 2 : 1);
        expect(sent.filter(m => m.kind === 'card')).toHaveLength(1);
        expect(writes).toEqual([]);
      } finally { close(); }
    }, 10000);

  it('keeps interrupt read-only until the delayed Codex receipt arrives', async () => {
    const { id, fixture, edits, sent, pick, writes, close } = await nativeHost();
    try {
      fixture.show('A', codexCommand);
      await hook('codex', 'permission-request', cx, id);
      await until(() => expect(sent).toHaveLength(1));
      pick('handback');
      await until(() => expect(edits).toHaveBeenCalledOnce());
      await hook('codex', 'interrupt', cx, id);
      const reads = fixture.reads;
      const [original] = fixture.rows;
      fixture.rows = [];
      fixture.asyncQuestion();
      await until(() => expect(fixture.reads).toBeGreaterThan(reads));
      expect(edits).toHaveBeenCalledOnce();
      original.revision++;
      original.body.resolution = { state: 'resolved', selectedOptionId: 'cancel' };
      fixture.rows.push(original);
      await until(() => expect(edits.mock.calls.at(-1)?.[1].title).toMatch(/^Turn stopped in Orca ·/));
      expect(sent.filter(m => m.kind === 'card')).toHaveLength(1);
      expect(writes).toEqual([]);
      expect(d.permissionRouter.pendingCount()).toBe(0);
    } finally { close(); }
  }, 10000);

  it.each(['changed', 'fence', 'unresolved', 'other option'] as const)(
    'never infers a Codex stop from interrupt alone: %s', async reason => {
      const { id, fixture, sent, edits, writes, close } = await nativeHost();
      try {
        fixture.show('A', codexCommand);
        await hook('codex', 'permission-request', cx, id);
        await until(() => expect(sent).toHaveLength(1));
        await hook('codex', 'interrupt', cx, id);
        expect(d.permissionRouter.pendingCount()).toBe(0);
        const [row] = fixture.rows;
        if (reason === 'changed') row.body.detail = 'different command';
        if (reason === 'fence') fixture.switchOnReceipt = true;
        if (reason !== 'unresolved') {
          row.revision++;
          row.body.resolution = { state: 'resolved', selectedOptionId: reason === 'other option' ? 'accept' : 'cancel' };
        }
        await until(() => expect(edits).toHaveBeenCalledOnce());
        expect(edits.mock.calls[0][1].title).toMatch(reason === 'other option' ? /^Allowed in Orca ·/ : /^Closed in Orca ·/);
        expect(edits.mock.calls[0][1].buttons).toBeUndefined();
        expect(writes).toEqual([]);
      } finally { close(); }
    }, 10000);

  it('does not rearm an interrupted command when the next Codex turn starts', async () => {
    const { id, fixture, sent, edits, writes, close } = await nativeHost();
    try {
      fixture.show('A', codexCommand);
      await hook('codex', 'permission-request', cx, id);
      await until(() => expect(sent).toHaveLength(1));
      await hook('codex', 'interrupt', cx, id);
      fixture.rows[0].revision++;
      await hook('codex', 'user-prompt-submit', cx, id);
      fixture.show('B', { ...codexCommand, detail: 'new command' });
      await until(() => expect(sent.some(m => m.kind === 'card' && m.body.includes('new command'))).toBe(true));
      expect(sent.filter(m => m.kind === 'card')).toHaveLength(2);
      expect(d.permissionRouter.pendingCount()).toBe(1);
      fixture.rows[0].revision++;
      fixture.rows[0].body.resolution = { state: 'resolved', selectedOptionId: 'cancel' };
      await until(() => expect(edits.mock.calls[0]?.[1].title).toMatch(/^Turn stopped in Orca ·/));
      expect(edits.mock.calls[0][0]).toBe('1');
      expect(d.permissionRouter.pendingCount()).toBe(1);
      expect(writes).toEqual([]);
    } finally { close(); }
  }, 10000);

  it.each(['accept', 'cancel'] as const)('keeps a verified local Codex Ask %s when Stop arrives first', async selectedOptionId => {
    const { id, fixture, sent, edits, writes, close } = await nativeHost();
    try {
      fixture.show('A', codexCommand);
      await hook('codex', 'permission-request', cx, id);
      await until(() => expect(sent).toHaveLength(1));
      await hook('codex', 'stop', cx, id);
      fixture.rows[0].revision++;
      fixture.rows[0].body.resolution = { state: 'resolved', selectedOptionId };
      await until(() => expect(edits.mock.calls.at(-1)?.[1].title).toMatch(
        selectedOptionId === 'accept' ? /^Allowed in Orca ·/ : /^Turn stopped in Orca ·/));
      expect(edits.mock.calls.at(-1)?.[0]).toBe('1');
      expect(writes).toEqual([]);
    } finally { close(); }
  }, 10000);

  it('keeps the local stop result when the Codex Ask card arrives late', async () => {
    const { id, fixture, adapter, edits, writes, close } = await nativeHost();
    let deliver!: (sent: { messageId: string }) => void;
    try {
      fixture.show('A', codexCommand);
      const send = vi.spyOn(adapter, 'send').mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
      await hook('codex', 'permission-request', cx, id);
      await until(() => expect(send).toHaveBeenCalledOnce());
      fixture.rows[0].revision++;
      fixture.rows[0].body.resolution = { state: 'resolved', selectedOptionId: 'cancel' };
      await until(() => expect(d.permissionRouter.pendingCount()).toBe(0));
      deliver({ messageId: 'late' });
      await until(() => expect(edits.mock.calls.at(-1)?.[1].title).toMatch(/^Turn stopped in Orca ·/));
      expect(edits.mock.calls.at(-1)?.[0]).toBe('late');
      expect(writes).toEqual([]);
    } finally { close(); }
  }, 10000);

  it.each(['fence', 'refused', 'already answered'] as const)('does not report a Codex Ask stop after %s', async reason => {
    const { id, fixture, sent, edits, writes, pick, close } = await nativeHost();
    try {
      fixture.show('A', codexCommand);
      await hook('codex', 'permission-request', cx, id);
      await until(() => expect(sent).toHaveLength(1));
      if (reason === 'fence') fixture.fence++;
      if (reason === 'refused') fixture.refuse = true;
      if (reason === 'already answered') fixture.rows = [];
      pick('stopturn');
      await until(() => expect(edits).toHaveBeenCalledOnce());
      expect(edits.mock.calls[0][1].title).toMatch(/^(Not confirmed|Closed in Orca)/);
      expect(edits.mock.calls[0][1].buttons).toBeUndefined();
      expect(writes).toHaveLength(reason === 'refused' ? 1 : 0);
    } finally { close(); }
  });

  it('keeps the Codex Ask stop action exclusive to an authorized Feishu click', async () => {
    const { id, fixture, sent, edits, writes, pick, close, click } = await nativeHost();
    try {
      fixture.show('A', codexCommand);
      await hook('codex', 'permission-request', cx, id);
      await until(() => expect(sent).toHaveLength(1));
      const pending = d.sessions.get('hook:codex:id:cx')!.pending!;
      const stop = 'stopturn:' + pending.requestId;
      const card = buildCard(sent[0] as Extract<OutgoingMessage, {kind:'card'}>) as any;
      const buttons = card.body.elements.filter((e: any) => e.tag === 'column_set').flatMap((e: any) =>
        e.columns.map((c: any) => c.elements[0]));
      expect(buttons[1]).toMatchObject({ type: 'danger', behaviors: [{ type: 'callback', value: { tlive: stop } }] });
      click(stop, { userId: 'stranger' });
      click(stop, { channel: 'telegram' });
      click('try a different command', { replyToMessageId: '1' });
      await until(() => expect(sent.at(-1)).toMatchObject({ kind: 'text', text: expect.stringContaining('Stop turn') }));
      expect(pending.local).toBe(true);
      expect(d.permissionRouter.isPending(pending.requestId)).toBe(true);
      expect(writes).toEqual([]);
      pick('stopturn');
      await until(() => expect(edits).toHaveBeenCalledOnce());
      expect(writes.map(w => w.params.optionId)).toEqual(['cancel']);
    } finally { close(); }
  }, 10000);

  it('does not attribute a changed local Codex Ask command to the original card', async () => {
    const { id, fixture, sent, edits, writes, close } = await nativeHost();
    try {
      fixture.show('A', codexCommand);
      await hook('codex', 'permission-request', cx, id);
      await until(() => expect(sent).toHaveLength(1));
      fixture.rows[0].body.detail = 'other command';
      fixture.rows[0].revision++;
      fixture.rows[0].body.resolution = { state: 'resolved', selectedOptionId: 'cancel' };
      await until(() => expect(edits).toHaveBeenCalledOnce());
      expect(edits.mock.calls[0][1].title).toMatch(/^Closed in Orca ·/);
      expect(writes).toEqual([]);
    } finally { close(); }
  });

  it.each(['codex', 'antigravity'] as const)('mirrors %s after releasing the hook, native and Feishu each win once', async vendor => {
    const { id, fixture, edits, sent, pick, writes, close } = await nativeHost();
    try {
      const raw = vendor === 'codex' ? cx : ag;
      fixture.provider = vendor === 'codex' ? 'cx' : 'ag';
      let finished = false;
      const p = hook(vendor, 'permission-request', raw, id).then(out => { finished = true; return out; });
      await until(() => expect(finished || sent.length > 0).toBe(true));
      if (!finished) { pick('handback'); await p; }
      expect(sent).toHaveLength(0);
      expect(JSON.parse(await p)).toEqual(vendor === 'codex' ? {} : { decision:'ask' });
      fixture.show('A'); fixture.show('B');
      await until(() => expect(sent).toHaveLength(2));
      expect(JSON.stringify(sent)).not.toMatch(/allowtool:|pause:/);
      fixture.rows[1].body.resolution = { state: 'resolved', selectedOptionId: 'no' };
      fixture.rows[1].revision++;
      await until(() => expect(edits).toHaveBeenCalledOnce());
      expect(edits.mock.calls[0][1]).toMatchObject({title: expect.stringContaining('Denied in Orca')});
      expect(d.permissionRouter.pendingCount()).toBe(1);
      pick('approve');
      await until(() => expect(edits).toHaveBeenCalledTimes(2));
      expect(edits.mock.calls[1][1]).toMatchObject({title: expect.stringContaining('Allowed')});
      expect(writes).toHaveLength(1);
      const fields = { expectedRevision: 2, itemId: 'A', optionId: 'yes' };
      const payloadFingerprint = createHash('sha256').update(JSON.stringify({ fields, method:'agentSession.respondTo:approval',sessionId:id })).digest('hex');
      expect(writes[0]).toMatchObject({method:'agentSession.respondToApproval',params:{...fields,envelope:{payloadFingerprint}}});
    } finally { close(); }
  });

  it.each([['antigravity', 'no', 'Denied'], ['antigravity', 'yes', 'Allowed'], ['codex', 'no', 'Denied']] as const)(
    'updates the same %s card after handback and a local %s decision', async (vendor, selectedOptionId, label) => {
      const { id, fixture, edits, sent, pick, writes, close } = await nativeHost();
      try {
        fixture.provider = vendor === 'antigravity' ? 'ag' : 'cx';
        fixture.show('A', { title: '/bin/date -u', detail: null });
        await hook(vendor, 'permission-request', vendor === 'antigravity' ? ag : cx, id);
        await until(() => expect(sent).toHaveLength(1));
        pick('handback');
        await until(() => expect(edits).toHaveBeenCalledOnce());
        const first = edits.mock.calls[0][1];
        expect(first.title).toMatch(/^Answer in Orca ·/);
        expect(first.buttons).toBeUndefined();
        expect(d.permissionRouter.pendingCount()).toBe(0);
        expect(writes).toEqual([]);
        pick('approve');
        await until(() => expect(sent.at(-1)).toMatchObject({ kind: 'text', text: STALE_CARD_NOTICE }));
        fixture.rows[0].body.resolution = { state: 'resolved', selectedOptionId };
        fixture.rows[0].revision++;
        await until(() => expect(edits).toHaveBeenCalledTimes(2));
        expect(edits.mock.calls[1]).toMatchObject(['1', { title: label + ' in Orca · ' + first.title.split(' · ').slice(1).join(' · '),
          body: first.body }]);
        expect(edits.mock.calls[1][1].buttons).toBeUndefined();
        expect(sent.filter(m => m.kind === 'card')).toHaveLength(1);
        expect(writes).toEqual([]);
        expect(d.permissionRouter.pendingCount()).toBe(0);
      } finally { close(); }
    }, 10000);

  it('serializes a delayed handback edit before the final local decision even across Stop', async () => {
    const { id, fixture, sent, edits, pick, writes, close } = await nativeHost();
    let release!: () => void;
    try {
      fixture.provider = 'ag';
      fixture.show('A');
      edits.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
      await hook('antigravity', 'permission-request', ag, id);
      await until(() => expect(sent).toHaveLength(1));
      pick('handback');
      await until(() => expect(edits).toHaveBeenCalledOnce());
      const reads = fixture.reads;
      await hook('antigravity', 'stop', { ...ag, terminationReason: 'NO_TOOL_CALL' }, id);
      await until(() => expect(fixture.reads).toBeGreaterThan(reads));
      fixture.rows[0].body.resolution = { state: 'resolved', selectedOptionId: 'no' };
      fixture.rows[0].revision++;
      await until(() => expect(fixture.reads).toBeGreaterThan(reads + 1));
      expect(edits).toHaveBeenCalledOnce();
      release();
      await until(() => expect(edits).toHaveBeenCalledTimes(2));
      expect(edits.mock.calls.map(([mid, card]) => [mid, card.title.split(' · ')[0]])).toEqual([
        ['1', 'Answer in Orca'], ['1', 'Denied in Orca'],
      ]);
      expect(writes).toEqual([]);
    } finally { release?.(); close(); }
  }, 10000);

  it('updates a late Feishu delivery without registering a second live approval', async () => {
    const { id, fixture, adapter, click, edits, writes, close } = await nativeHost();
    let deliver!: (sent: { messageId: string }) => void;
    try {
      fixture.show('A');
      const send = vi.spyOn(adapter, 'send').mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
      await hook('codex', 'permission-request', cx, id);
      await until(() => expect(send).toHaveBeenCalledOnce());
      click('handback:' + d.sessions.get('hook:codex:id:cx')!.pending!.requestId);
      await until(() => expect(d.permissionRouter.pendingCount()).toBe(0));
      const reads = fixture.reads;
      fixture.rows[0].body.resolution = { state: 'resolved', selectedOptionId: 'yes' };
      fixture.rows[0].revision++;
      await until(() => expect(fixture.reads).toBeGreaterThan(reads + 1));
      deliver({ messageId: 'late' });
      await until(() => expect(edits).toHaveBeenCalledTimes(2));
      expect(edits.mock.calls.map(([mid, card]) => [mid, card.title.split(' · ')[0]])).toEqual([
        ['late', 'Answer in Orca'], ['late', 'Allowed in Orca'],
      ]);
      expect(writes).toEqual([]);
      expect(d.permissionRouter.pendingCount()).toBe(0);
    } finally { close(); }
  }, 10000);

  it.each(['changed', 'same revision', 'wrong agent', 'ambiguous', 'unresolved', 'fence', 'replacement'] as const)(
    'never attributes an unverified result to a handed-back card: %s', async action => {
      const { id, fixture, sent, edits, writes, pick, close } = await nativeHost();
      try {
        fixture.show('A');
        fixture.show('B');
        await hook('codex', 'permission-request', cx, id);
        await until(() => expect(sent).toHaveLength(2));
        pick('handback', 0);
        await until(() => expect(edits).toHaveBeenCalledOnce());
        expect(d.permissionRouter.pendingCount()).toBe(1);
        const [a, b] = fixture.rows;
        if (action !== 'same revision') a.revision++;
        if (action === 'changed') a.body.detail = 'another command';
        if (action === 'wrong agent') a.agentId = 'other';
        if (action === 'ambiguous') a.body.options.push({ id: 'yes', intent: 'reject_once' });
        if (action === 'fence') fixture.fence++;
        if (action !== 'replacement') a.body.resolution = { state: action === 'unresolved' ? 'cancelled' : 'resolved', selectedOptionId: 'yes' };
        b.body.resolution = { state: 'resolved', selectedOptionId: 'no' };
        b.revision++;
        await until(() => expect(edits.mock.calls.some(([mid]) => mid === '2')).toBe(true));
        expect(edits.mock.calls.filter(([mid]) => mid === '1')).toHaveLength(1);
        expect(sent.filter(m => m.kind === 'card')).toHaveLength(2);
        expect(d.permissionRouter.pendingCount()).toBe(0);
        expect(writes).toEqual([]);
      } finally { close(); }
    }, 10000);

  it('discards a local receipt if the host fence rolls over while reading that item', async () => {
    const { id, fixture, sent, edits, writes, pick, close } = await nativeHost();
    try {
      fixture.show('A');
      await hook('codex', 'permission-request', cx, id);
      await until(() => expect(sent).toHaveLength(1));
      pick('handback');
      await until(() => expect(edits).toHaveBeenCalledOnce());
      fixture.switchOnReceipt = true;
      fixture.rows[0].revision++;
      fixture.rows[0].body.resolution = { state: 'resolved', selectedOptionId: 'yes' };
      const reads = fixture.reads;
      await until(() => expect(fixture.reads).toBeGreaterThan(reads + 1));
      expect(fixture.fence).toBeGreaterThan(4);
      expect(edits).toHaveBeenCalledOnce();
      expect(writes).toEqual([]);
    } finally { close(); }
  });

  it('only relays safe host options and never reports a refused answer as approved', async () =>{
    const { id, fixture, sent, edits, writes, pick, close } = await nativeHost();
    try {
      fixture.show('private',{personOnly:true});
      fixture.show('bad',{detail:'password=DO_NOT_DISPLAY'});
      fixture.show('ok');
      fixture.refuse = true;
      await hook('codex','user-prompt-submit',cx,id);
      await until(() => expect(sent).toHaveLength(1));
      expect(JSON.stringify(sent)).not.toContain('DO_NOT_DISPLAY');
      pick('approve');
      await until(() => expect(edits).toHaveBeenCalledOnce());
      expect(edits.mock.calls[0][1].title).toContain('Not confirmed');
      expect(writes.map(w => w.params.itemId)).toEqual(['ok']);
      await hook('codex','interrupt',cx,id);
      expect(d.permissionRouter.pendingCount()).toBe(0);
    } finally { close(); }
  });

  it.each(['codex', 'antigravity'] as const)('answers %s choices with the native option IDs', async vendor => {
    const { id, fixture, edits, sent, pick, writes, close } = await nativeHost();
    try {
      const q = { id: 'part', question: 'Pick one', options: [{ id: 'a', label: 'One' }, { id: 'b', label: 'Two' }] };
      const grouped = vendor === 'antigravity';
      fixture.provider = grouped ? 'ag' : 'cx';
      fixture.show('Q', { kind: 'question', ...q, ...(grouped ? { questions: [q] } : {}) });
      await hook(vendor, 'user-prompt-submit', grouped ? ag : cx, id);
      await until(() => expect(sent).toHaveLength(1));
      pick('ask');
      await until(() => expect(edits).toHaveBeenCalledOnce());
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({ method: 'agentSession.respondToQuestion', params: {
        itemId: 'Q', ...(grouped ? { answers: [{ questionId: 'part', optionIds: ['a'] }] } : { optionId: 'a' }),
      } });
      expect(edits.mock.calls[0][1].title).toContain('Answered');
    } finally { close(); }
  });

  it.each(['group', 'single', 'batch', 'unknown option', 'unknown question', 'duplicate', 'multiple', 'missing',
    'edited', 'free text', 'skipped', 'unchanged revision', 'other agent', 'shortened'] as const)(
    'settles a local Orca question from the original choices: %s', async action => {
      const { id, fixture, edits, sent, writes, pick, close } = await nativeHost();
      try {
        fixture.provider = 'ag';
        const direction = { id: 'q1', question: '选择测试方向', multiSelect: false,
          options: [{ id: 'o1', label: '东边' }, { id: 'o2', label: '西边' }] };
        const color = { id: 'q2', question: '选择颜色', multiSelect: true,
          options: [{ id: 'o1', label: '青色' }, { id: 'o2', label: '橙色' }] };
        const batch = action === 'batch' || action === 'missing';
        fixture.show('Q', { kind: 'question', question: direction.question, options: direction.options,
          ...(action === 'single' ? {} : { questions: batch ? [direction, color] : [direction] }) });
        await hook('antigravity', 'user-prompt-submit', ag, id);
        await until(() => expect(sent).toHaveLength(1));
        const row = fixture.rows[0];
        const answers = [{ questionId: 'q1', optionIds: ['o1'] }];
        if (action === 'batch') answers.unshift({ questionId: 'q2', optionIds: ['o2', 'o1'] });
        if (action === 'unknown option') answers[0].optionIds = ['other'];
        if (action === 'unknown question') answers[0].questionId = 'other';
        if (action === 'multiple') answers[0].optionIds.push('o2');
        if (action === 'duplicate') answers.push(answers[0]);
        if (action === 'free text') Object.assign(answers[0], { text: 'PRIVATE_REPLY' });
        if (action === 'skipped') answers[0].optionIds = [];
        if (action === 'edited') row.body.questions[0].options[0].label = 'PRIVATE_REPLY';
        if (action === 'other agent') row.agentId = 'other';
        if (action === 'shortened') row.shortened = true;
        if (action !== 'unchanged revision') row.revision++;
        row.body.resolution = action === 'single' ? { state: 'resolved', selectedOptionId: 'o1' }
          : { state: 'resolved', selectedOptionId: 'question-group:' + JSON.stringify(answers), answers };
        await until(() => expect(edits).toHaveBeenCalledOnce());
        const [messageId, card] = edits.mock.calls[0];
        expect(messageId).toBe('1');
        expect(card.buttons).toBeUndefined();
        expect(card.body).not.toContain('PRIVATE_REPLY');
        if (['group', 'single', 'batch'].includes(action)) {
          expect(card.title).toMatch(/^Answered in Orca ·/);
          expect(card.body).toContain(action === 'batch' ? '> Answered: 东边; 橙色, 青色' : '> Answered: 东边');
        } else expect(card.body).not.toContain('> Answered:');
        expect(d.permissionRouter.pendingCount()).toBe(0);
        expect(sent).toHaveLength(1);
        if (action === 'group') {
          pick('ask');
          await until(() => expect(sent[1]).toMatchObject({ kind: 'text', text: STALE_CARD_NOTICE }));
          expect(edits).toHaveBeenCalledOnce();
        }
        expect(writes).toEqual([]);
      } finally { close(); }
    }, 10000);

  it('keeps Codex async choices past Stop and sends one quoted reply after an explicit pick', async () => {
    const { id, fixture, sent, edits, writes, pick, close } = await nativeHost();
    try {
      await hook('codex', 'user-prompt-submit', cx, id);
      await until(() => expect(fixture.reads).toBeGreaterThan(0));
      fixture.asyncQuestion();
      fixture.working = false;
      await hook('codex', 'stop', cx, id);
      await until(() => expect(sent.some(m => m.kind === 'card' && m.ask?.question === 'Pick a direction')).toBe(true));
      expect(writes).toEqual([]);
      const index = sent.findIndex(m => m.kind === 'card' && m.ask);
      const card = sent[index] as Extract<OutgoingMessage, { kind: 'card' }>;
      expect(card.inputAction).toBeUndefined();
      pick('ask', index);
      pick('ask', index);
      await until(() => expect(edits).toHaveBeenCalledOnce());
      expect(writes).toHaveLength(1);
      const body = { blocks: [{ text: '> Pick a direction\n\nEast', type: 'text' }], kind: 'message', role: 'user' };
      const payloadFingerprint = createHash('sha256').update(JSON.stringify({ fields: { body }, method: 'agentSession.send', sessionId: id })).digest('hex');
      expect(writes[0]).toMatchObject({ method: 'agentSession.send', params: { body, envelope: {
        payloadFingerprint, expectedRuntimeFence: 4, sessionId: id,
      } } });
      expect(edits.mock.calls[0][1].title).toContain('Answered');
    } finally { close(); }
  }, 10000);

  it('settles a delayed Codex receipt by the original message ID without resending', async () => {
    const { id, fixture, sent, edits, writes, pick, close } = await nativeHost();
    try {
      fixture.asyncQuestion();
      fixture.dispatch = 'pending';
      fixture.submissions.push({ clientMessageId: 'other', fence: 4, dispatchState: 'accepted' });
      await hook('codex', 'user-prompt-submit', cx, id);
      await until(() => expect(sent).toHaveLength(1));
      pick('ask');
      await until(() => expect(writes).toHaveLength(1));
      const clientMessageId = writes[0].params.envelope.clientOperationId;
      const reads = fixture.reads;
      await until(() => expect(fixture.reads).toBeGreaterThan(reads));
      expect(edits).not.toHaveBeenCalled();
      fixture.submissions.push({ clientMessageId, fence: 4, dispatchState: 'accepted' });
      await until(() => expect(edits).toHaveBeenCalledOnce());
      expect(edits.mock.calls[0]).toMatchObject(['1', { title: expect.stringMatching(/^Answered ·/),
        body: expect.stringContaining('> Answered: East') }]);
      expect(edits.mock.calls[0][1].buttons).toBeUndefined();
      expect(writes).toHaveLength(1);
      expect(sent).toHaveLength(1);
    } finally { close(); }
  });

  it('validates the final row when Orca returns the forwarded message ID immediately', async () => {
    const { id, fixture, sent, edits, writes, pick, close } = await nativeHost();
    try {
      fixture.asyncQuestion();
      fixture.dispatch = 'forwarded';
      await hook('codex', 'user-prompt-submit', cx, id);
      await until(() => expect(sent).toHaveLength(1));
      pick('ask');
      await until(() => expect(edits).toHaveBeenCalledOnce());
      expect(edits.mock.calls[0][1].title).toMatch(/^Answered ·/);
      expect(writes).toHaveLength(1);
    } finally { close(); }
  });

  it.each(['accepted', 'lost ack', 'late row', 'edited', 'foreign queue', 'other fence',
    'rejected', 'unread', 'ambiguous', 'shortened', 'subagent'] as const)(
    'matches a queued Codex receipt to the original operation and answer: %s', async action => {
      const { id, fixture, sent, edits, writes, pick, close } = await nativeHost();
      try {
        fixture.asyncQuestion();
        fixture.dispatch = action === 'lost ack' ? 'disconnect' : 'pending';
        await hook('codex', 'user-prompt-submit', cx, id);
        await until(() => expect(sent).toHaveLength(1));
        pick('ask');
        await until(() => expect(writes).toHaveLength(1));
        const { envelope, body } = writes[0].params;
        fixture.waiting = false;
        fixture.reply(action === 'edited' ? '> Pick a direction\n\nWest' : body.blocks[0].text);
        const receipt = fixture.submissions[0];
        receipt.queuedMessageId = action === 'foreign queue' ? 'other' : envelope.clientOperationId;
        expect(receipt.clientMessageId).not.toBe(envelope.clientOperationId);
        if (action === 'other fence') receipt.fence++;
        if (action === 'rejected') receipt.dispatchState = 'rejected';
        if (action === 'unread') receipt.notAnswered = true;
        if (action === 'ambiguous') fixture.submissions.push({ ...receipt, clientMessageId: 'other' });
        if (action === 'shortened') fixture.rows[1].shortened = true;
        if (action === 'subagent') fixture.rows[1].agentId = 'worker';
        if (action === 'late row') {
          const row = fixture.rows.pop();
          const reads = fixture.reads;
          await until(() => expect(fixture.reads).toBeGreaterThan(reads));
          expect(edits).not.toHaveBeenCalled();
          fixture.rows.push(row);
        }
        await until(() => expect(edits).toHaveBeenCalledOnce());
        const [messageId, card] = edits.mock.calls[0];
        expect(messageId).toBe('1');
        expect(card.buttons).toBeUndefined();
        if (['accepted', 'lost ack', 'late row'].includes(action)) {
          expect(card.title).toMatch(/^Answered ·/);
          expect(card.body).toContain('> Answered: East');
        } else {
          expect(card.title).toMatch(/^Not confirmed/);
          expect(card.body).not.toContain('> Answered:');
        }
        expect(writes).toHaveLength(1);
        expect(sent).toHaveLength(1);
      } finally { close(); }
    }, 10000);

  it.each(['answered', 'waiting', 'queued', 'changed', 'wrong thread', 'rejected', 'replacement', 'free text'] as const)(
    'reconciles a remote pick racing a local Codex reply (%s)', async scenario => {
      const { id, fixture, sent, edits, writes, pick, close } = await nativeHost();
      try {
        fixture.asyncQuestion();
        await hook('codex', 'user-prompt-submit', cx, id);
        await until(() => expect(sent).toHaveLength(1));
        // 飞书选 East 时 Orca 已选 West，等待状态、正文和回执可能分别到达。
        fixture.waiting = scenario === 'waiting';
        const text = '> Pick a direction\n\nWest';
        if (scenario === 'queued') fixture.queued = [{ messageId: 'queued' }];
        else fixture.reply(scenario === 'free text' ? '> Pick a direction\n\nPRIVATE_TEXT' : text,
          scenario === 'rejected' ? 'rejected' : scenario === 'replacement' ? 'pending' : 'accepted');
        if (scenario === 'changed') fixture.rows[0].revision++;
        if (scenario === 'wrong thread') fixture.provider = 'other';
        const reads = fixture.reads;
        pick('ask');
        if (scenario === 'queued' || scenario === 'replacement') {
          await until(() => expect(fixture.reads).toBeGreaterThan(reads));
          if (scenario === 'queued') {
            fixture.queued = [];
            fixture.reply(text, 'pending');
            await until(() => expect(fixture.reads).toBeGreaterThan(reads + 1));
            fixture.submissions[0].dispatchState = 'accepted';
          } else {
            fixture.rows[1].itemId = 'orca:replacement';
            fixture.submissions.push({ clientMessageId: 'replacement', fence: 4, dispatchState: 'accepted' });
          }
        }
        await until(() => expect(edits).toHaveBeenCalledOnce());
        const [messageId, card] = edits.mock.calls[0];
        expect(messageId).toBe('1');
        expect(card.buttons).toBeUndefined();
        expect(card.body).not.toContain('PRIVATE_TEXT');
        expect(card.body).not.toContain('> Answered: East');
        expect(writes).toEqual([]);
        expect(sent).toHaveLength(1);
        expect(d.permissionRouter.pendingCount()).toBe(0);
        if (scenario === 'answered' || scenario === 'waiting' || scenario === 'queued') {
          expect(card.title).toMatch(/^Answered in Orca ·/);
          expect(card.body).toContain('> Answered: West');
        } else {
          expect(card.title).toMatch(/^Closed in Orca ·/);
          expect(card.body).not.toContain('> Answered:');
        }
      } finally { close(); }
    }, 10000);

  it('settles a queued local Codex answer only after its receipt arrives', async () => {
    const { id, fixture, sent, edits, writes, close } = await nativeHost();
    try {
      fixture.asyncQuestion();
      await hook('codex', 'user-prompt-submit', cx, id);
      await until(() => expect(sent).toHaveLength(1));
      fixture.waiting = false;
      fixture.queued = [{ messageId: 'queued' }];
      const reads = fixture.reads;
      await until(() => expect(fixture.reads).toBeGreaterThan(reads));
      fixture.queued = [];
      fixture.reply('> Pick a direction\n\nWest', 'pending');
      await until(() => expect(fixture.reads).toBeGreaterThan(reads + 1));
      fixture.submissions[0].dispatchState = 'accepted';
      await until(() => expect(edits).toHaveBeenCalledOnce());
      expect(edits.mock.calls[0]).toMatchObject(['1', { title: expect.stringMatching(/^Answered in Orca ·/),
        body: expect.stringContaining('> Answered: West') }]);
      expect(edits.mock.calls[0][1].buttons).toBeUndefined();
      expect(writes).toEqual([]);
      expect(sent).toHaveLength(1);
      expect(d.permissionRouter.pendingCount()).toBe(0);
    } finally { close(); }
  }, 10000);

  it.each(['wrong id', 'wrong fence', 'not answered', 'new thread', 'rejected', 'lost ack'] as const)(
    'checks the final Codex submission after %s', async action => {
      const { id, fixture, sent, edits, writes, pick, close } = await nativeHost();
      try {
        fixture.asyncQuestion();
        fixture.dispatch = action === 'lost ack' ? 'disconnect' : 'pending';
        await hook('codex', 'user-prompt-submit', cx, id);
        await until(() => expect(sent).toHaveLength(1));
        pick('ask');
        await until(() => expect(writes).toHaveLength(1));
        if (action === 'new thread') fixture.provider = 'other';
        fixture.submissions.push({
          clientMessageId: action === 'wrong id' ? 'other' : writes[0].params.envelope.clientOperationId,
          dispatchState: action === 'rejected' ? 'rejected' : 'accepted',
          fence: action === 'wrong fence' ? 3 : 4, notAnswered: action === 'not answered',
        });
        await until(() => expect(edits).toHaveBeenCalledOnce());
        const card = edits.mock.calls[0][1];
        if (action === 'lost ack') expect(card.title).toMatch(/^Answered ·/);
        else {
          expect(card.title).toMatch(/^Not confirmed/);
          expect(card.body).not.toContain('> Answered:');
        }
        expect(writes).toHaveLength(1);
        expect(sent).toHaveLength(1);
      } finally { close(); }
    }, 10000);

  it.each(['free text', 'other question', 'other message', 'other fence', 'unread', 'changed', 'incomplete',
    'subagent', 'second reply', 'replacement', 'batch'] as const)('verifies local Codex choices for %s', async action => {
    const { id, fixture, sent, edits, writes, close } = await nativeHost();
    try {
      fixture.asyncQuestion();
      if (action === 'batch' || action === 'incomplete') {
        fixture.rows[0].body.blocks[1].input.questions.push({ title: 'Pick a color', options: ['Blue', 'Red'] });
      }
      await hook('codex', 'user-prompt-submit', cx, id);
      await until(() => expect(sent).toHaveLength(1));
      fixture.waiting = false;
      if (action === 'second reply') fixture.rows.push({ itemId: 'u', body: { kind: 'message', role: 'user' } });
      fixture.reply(action === 'free text' ? '> Pick a direction\n\nPRIVATE_TEXT' :
        action === 'other question' ? '> Other\n\nEast' :
        '> Pick a direction\n\nEast' + (action === 'batch' ? '\n\n> Pick a color\n\nRed' : ''));
      if (action === 'changed') fixture.rows[0].revision++;
      if (action === 'other message') fixture.submissions[0].clientMessageId = 'other';
      if (action === 'other fence') fixture.submissions[0].fence++;
      if (action === 'unread') fixture.submissions[0].notAnswered = true;
      if (action === 'subagent') fixture.rows[1].agentId = 'sub';
      if (action === 'replacement') {
        fixture.submissions[0].dispatchState = 'pending';
        await until(() => expect(d.permissionRouter.pendingCount()).toBe(0));
        fixture.rows[1].itemId = 'orca:replacement';
        fixture.submissions.push({ clientMessageId: 'replacement', fence: 4, dispatchState: 'accepted' });
      }
      await until(() => expect(edits).toHaveBeenCalledOnce());
      const card = edits.mock.calls[0][1];
      if (action === 'batch') {
        expect(card.title).toMatch(/^Answered in Orca ·/);
        expect(card.body).toContain('> Answered: East; Red');
      } else {
        expect(card.title).toMatch(/^Closed in Orca ·/);
        expect(card.body).not.toContain('> Answered:');
        expect(card.body).not.toContain('PRIVATE_TEXT');
      }
      expect(writes).toEqual([]);
      expect(sent).toHaveLength(1);
    } finally { close(); }
  }, 10000);

  it.each(['local', 'skip', 'queued', 'changed', 'handoff', 'rejected', 'unconfirmed'] as const)(
    'does not claim a successful Codex reply after %s', async action => {
      const { id, fixture, sent, edits, writes, pick, close } = await nativeHost();
      try {
        fixture.asyncQuestion();
        await hook('codex', 'user-prompt-submit', cx, id);
        await until(() => expect(sent).toHaveLength(1));
        if (action === 'local') fixture.rows.push({ itemId: 'u', revision: 1, body: { kind: 'message', role: 'user', blocks: [] } });
        if (action === 'skip') fixture.waiting = false;
        if (action === 'queued') fixture.queued = [{ messageId: 'queued' }];
        if (action === 'changed') fixture.rows[0].revision++;
        if (action === 'rejected') fixture.dispatch = 'rejected';
        if (action === 'unconfirmed') fixture.dispatch = 'pending';
        if (action !== 'local' && action !== 'skip') pick(action === 'handoff' ? 'askskip' : 'ask');
        await until(() => expect(edits).toHaveBeenCalledOnce());
        expect(writes).toHaveLength(action === 'rejected' || action === 'unconfirmed' ? 1 : 0);
        expect(edits.mock.calls[0][1].title).not.toMatch(/^Answered ·/);
        expect(d.permissionRouter.pendingCount()).toBe(0);
      } finally { close(); }
    }, 10000);

  it.each(['East', 'PRIVATE_TEXT'])('only echoes confirmed choices when a Codex question arrives late (%s)', async answer => {
    const { id, fixture, adapter, edits, writes, close } = await nativeHost();
    let deliver!: (sent: { messageId: string }) => void;
    try {
      fixture.asyncQuestion();
      const send = vi.spyOn(adapter, 'send').mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
      await hook('codex', 'user-prompt-submit', cx, id);
      await until(() => expect(send).toHaveBeenCalledOnce());
      fixture.waiting = false;
      fixture.reply('> Pick a direction\n\n' + answer);
      await until(() => expect(d.permissionRouter.pendingCount()).toBe(0));
      deliver({ messageId: 'late' });
      await until(() => expect(edits).toHaveBeenCalledOnce());
      const [messageId, card] = edits.mock.calls[0];
      expect(messageId).toBe('late');
      if (answer === 'East') {
        expect(card.title).toMatch(/^Answered in Orca ·/);
        expect(card.body).toContain('> Answered: East');
      } else {
        expect(card.title).toMatch(/^Closed in Orca ·/);
        expect(card.body).not.toContain('> Answered:');
        expect(card.body).not.toContain('PRIVATE_TEXT');
      }
      expect(card).not.toHaveProperty('buttons');
      expect(send).toHaveBeenCalledOnce();
      expect(writes).toEqual([]);
    } finally { close(); }
  }, 10000);

  it('keeps the same Codex batch usable when work pushes it outside the history tail', async () => {
    const { id, fixture, sent, edits, writes, pick, click, close } = await nativeHost();
    try {
      fixture.asyncQuestion();
      fixture.rows[0].body.blocks[1].input.questions.push({ title: 'Pick a color', options: ['Blue', 'Red'] });
      await hook('codex', 'user-prompt-submit', cx, id);
      await until(() => expect(sent).toHaveLength(1));
      fixture.work(24);
      const reads = fixture.reads;
      await until(() => expect(fixture.reads).toBeGreaterThan(reads + 1));
      expect(d.permissionRouter.pendingCount()).toBe(1);
      expect(edits).not.toHaveBeenCalled();
      pick('ask');
      await until(() => expect(edits).toHaveBeenCalledOnce());
      const second = edits.mock.calls[0][1] as Extract<OutgoingMessage, { kind: 'card' }>;
      expect(second.title).toContain('Question 2/2');
      fixture.work(100);
      click(second.buttons!.find(b => b.id.startsWith('ask:'))!.id);
      await until(() => expect(edits).toHaveBeenCalledTimes(2));
      expect(writes).toHaveLength(1);
      expect(writes[0].params.body.blocks[0].text).toBe('> Pick a direction\n\nEast\n\n> Pick a color\n\nBlue');
      expect(sent).toHaveLength(1);
    } finally { close(); }
  });

  it.each(['local', 'skip', 'skip during paging', 'edited', 'overlap', 'new session'] as const)(
    'rechecks a Codex question outside the history tail on %s', async action => {
      const { id, fixture, sent, edits, writes, pick, close } = await nativeHost();
      try {
        fixture.asyncQuestion();
        await hook('codex', 'user-prompt-submit', cx, id);
        await until(() => expect(sent).toHaveLength(1));
        fixture.work(30);
        if (action === 'local') fixture.reply('> Pick a direction\n\nWest');
        if (action === 'skip') fixture.waiting = false;
        if (action === 'skip during paging') fixture.onPage = () => { fixture.waiting = false; };
        if (action === 'edited') fixture.rows[0].body.blocks[1].input.questions[0].options[0] = 'North';
        if (action === 'overlap') fixture.asyncQuestion(2);
        if (action === 'new session') fixture.fence++;
        fixture.work(30);
        if (action !== 'local' && action !== 'skip') pick('ask');
        await until(() => expect(edits).toHaveBeenCalledOnce());
        expect(edits.mock.calls[0][1].title).toMatch(action === 'local' ? /^Answered in Orca/ : /^Closed in Orca/);
        if (action === 'local') expect(edits.mock.calls[0][1].body).toContain('> Answered: West');
        expect(writes).toEqual([]);
        expect(sent).toHaveLength(1);
      } finally { close(); }
    });

  it.each(['reply', 'new question', 'reply then question', 'queue', 'more work'] as const)(
    'rechecks the tail when paging races with %s', async change => {
      const { id, fixture, sent, edits, writes, pick, close } = await nativeHost();
      try {
        fixture.asyncQuestion();
        await hook('codex', 'user-prompt-submit', cx, id);
        await until(() => expect(sent).toHaveLength(1));
        fixture.work(75);
        fixture.onPage = () => {
          if (change.startsWith('reply')) fixture.reply('> Pick a direction\n\nWest');
          if (change.endsWith('question')) fixture.asyncQuestion(2);
          if (change === 'queue') fixture.queued.push({ messageId: 'queued' });
          if (change === 'more work') fixture.work(1);
        };
        pick('ask');
        await until(() => expect(edits).toHaveBeenCalledOnce());
        expect(fixture.onPage).toBeUndefined();
        expect(writes).toHaveLength(change === 'more work' ? 1 : 0);
        if (change.startsWith('reply')) expect(edits.mock.calls[0][1].body).toContain('> Answered: West');
      } finally { close(); }
    });

  it.each(['missing version', 'changing history'])('hands the answer back to Orca on %s', async change => {
    const { id, fixture, sent, edits, writes, pick, close } = await nativeHost();
    try {
      fixture.asyncQuestion();
      await hook('codex', 'user-prompt-submit', cx, id);
      await until(() => expect(sent).toHaveLength(1));
      fixture.work(25);
      if (change === 'missing version') fixture.versioned = false;
      else fixture.onPage = () => {
        fixture.work(1);
        fixture.onPage = () => fixture.work(1);
      };
      pick('ask');
      await until(() => expect(edits).toHaveBeenCalledOnce());
      expect(writes).toEqual([]);
      expect(edits.mock.calls[0][1].title).toMatch(/^Answer in Orca/);
    } finally { close(); }
  });

  it.each(['complete', 'shortened'])('keeps overlapping calls local across polls with %s history', async history => {
    const { id, fixture, sent, edits, writes, close } = await nativeHost();
    try {
      fixture.asyncQuestion();
      await hook('codex', 'user-prompt-submit', cx, id);
      await until(() => expect(sent).toHaveLength(1));
      fixture.work(31);
      if (history === 'shortened') fixture.rows[1] = { itemId: 'partial', revision: 1, shortened: true,
        body: { kind: 'message', role: 'assistant', blocks: [] } };
      fixture.asyncQuestion(2);
      await until(() => expect(edits).toHaveBeenCalledOnce());
      const tails = fixture.tails;
      await until(() => expect(fixture.tails).toBeGreaterThan(tails));
      fixture.work(30);
      fixture.asyncQuestion(3);
      await until(() => expect(fixture.tails).toBeGreaterThan(tails + 1));
      await until(() => expect(fixture.tails).toBeGreaterThan(tails + 2));
      expect(sent).toHaveLength(1);
      expect(d.permissionRouter.pendingCount()).toBe(0);
      fixture.reply('Next');
      fixture.work(30);
      fixture.asyncQuestion(4);
      await until(() => expect(sent).toHaveLength(2));
      expect(writes).toEqual([]);
    } finally { close(); }
  });

  it('finds a user reply between overlapping calls and a new question after idle restart', async () => {
    const { id, fixture, sent, edits, close } = await nativeHost();
    try {
      fixture.asyncQuestion();
      await hook('codex', 'user-prompt-submit', cx, id);
      await until(() => expect(sent).toHaveLength(1));
      fixture.work(30);
      fixture.asyncQuestion(2);
      fixture.working = false;
      await until(() => expect(edits).toHaveBeenCalledOnce());
      // 冲突撤卡这一轮已空闲，另外三轮后监听器自动退出。
      const tails = fixture.tails;
      await until(() => expect(fixture.tails).toBeGreaterThanOrEqual(tails + 3));
      fixture.reply('Next');
      fixture.work(75);
      fixture.asyncQuestion(3);
      fixture.working = true;
      await hook('codex', 'user-prompt-submit', cx, id);
      await until(() => expect(fixture.tails).toBeGreaterThan(tails + 4));
      expect(sent).toHaveLength(2);
      expect(d.permissionRouter.pendingCount()).toBe(1);
    } finally { close(); }
  });

  it('avoids rescanning unchanged history but still checks the original question', async () => {
    const { id, fixture, sent, edits, writes, pick, close } = await nativeHost();
    try {
      fixture.asyncQuestion();
      await hook('codex', 'user-prompt-submit', cx, id);
      await until(() => expect(sent).toHaveLength(1));
      fixture.work(10000);
      await until(() => expect(fixture.olderReads).toBeGreaterThan(0));
      await until(() => expect(fixture.tails).toBeGreaterThanOrEqual(3));
      const reads = fixture.olderReads;
      await until(() => expect(fixture.tails).toBeGreaterThanOrEqual(4));
      expect(fixture.olderReads).toBe(reads);
      expect(d.permissionRouter.pendingCount()).toBe(1);
      fixture.rows[0].body.blocks[1].input.questions[0].options[0] = 'North';
      pick('ask');
      await until(() => expect(edits).toHaveBeenCalledOnce());
      expect(writes).toEqual([]);
    } finally { close(); }
  });

  it('keeps a live Codex async card through Stop and submits a complete batch once', async () => {
    const { id, fixture, sent, edits, writes, pick, click, close } = await nativeHost();
    try {
      fixture.asyncQuestion();
      fixture.rows[0].body.blocks[1].input.questions.push({ title: 'Pick a color', options: ['Blue', 'Red'] });
      await hook('codex', 'user-prompt-submit', cx, id);
      await until(() => expect(sent).toHaveLength(1));
      pick('ask');
      pick('ask');
      await until(() => expect(edits.mock.calls.length).toBeGreaterThan(0));
      expect(d.permissionRouter.pendingCount()).toBe(1);
      await until(() => expect(edits).toHaveBeenCalledOnce());
      expect(writes).toEqual([]);
      fixture.working = false;
      await hook('codex', 'stop', cx, id);
      expect(d.permissionRouter.pendingCount()).toBe(1);
      const second = edits.mock.calls[0][1] as Extract<OutgoingMessage, { kind: 'card' }>;
      click(second.buttons!.find(b => b.id.startsWith('ask:'))!.id);
      await until(() => expect(writes).toHaveLength(1));
      expect(writes[0].params.body.blocks[0].text).toBe('> Pick a direction\n\nEast\n\n> Pick a color\n\nBlue');
      expect(sent).toHaveLength(1);
    } finally { close(); }
  });

  it('still retires a regular native approval on Stop even if the host snapshot is late', async () => {
    const { id, fixture, sent, writes, pick, close } = await nativeHost();
    try {
      fixture.show('A');
      await hook('codex', 'permission-request', cx, id);
      await until(() => expect(sent).toHaveLength(1));
      await hook('codex', 'stop', cx, id);
      expect(d.permissionRouter.pendingCount()).toBe(0);
      pick('approve');
      expect(writes).toEqual([]);
    } finally { close(); }
  });

  it('only offers the complete, unmasked root question from the waiting session', async () => {
    const { id, fixture, sent, writes, close } = await nativeHost();
    try {
      fixture.asyncQuestion();
      const original = fixture.rows[0];
      const masked = structuredClone(original);
      masked.body.blocks[1].input.questions[0].options[1] = 'password=DO_NOT_DISPLAY';
      fixture.rows = [masked];
      await hook('codex', 'user-prompt-submit', cx, id);
      await until(() => expect(fixture.reads).toBeGreaterThan(0));
      fixture.rows = [original, { ...masked, itemId: 'sub', agentId: 'other' }];
      await until(() => expect(sent).toHaveLength(1));
      expect(JSON.stringify(sent)).not.toContain('DO_NOT_DISPLAY');
      expect(JSON.stringify(sent)).toContain('West');
      expect(writes).toEqual([]);
    } finally { close(); }
  });

  it('keeps credential-bearing commands local before encoding Feishu cards', async () => {
    const { id, fixture, sent, writes, close } = await nativeHost();
    try {
      fixture.provider = 'ag';
      const join = '\\\n';
      fixture.show('before', { title: `/example/task --password ${join}  SYNTHETIC_BEFORE`, detail: null });
      fixture.show('inside', { title: `/example/task --pass${join}word SYNTHETIC_INSIDE`, detail: null });
      fixture.show('tail', { title: `/example/task --password part${join}SYNTHETIC_TAIL`, detail: null });
      fixture.show('bearer', { title: '/example/task --auth Bearer SYNTHETIC_BEARER', detail: null });
      fixture.show('flag', { title: '/example/task --password SYNTHETIC_FLAG', detail: null });
      fixture.show('url', { title: '/example/task https://user:SYNTHETIC_URL@example.invalid', detail: null });
      fixture.show('known', { title: '/example/task password=SYNTHETIC_ASSIGN', detail: null });
      fixture.show('safe', { title: '/bin/date -u', detail: null });
      await hook('antigravity', 'permission-request', ag, id);
      await until(() => expect(JSON.stringify(sent)).toContain('/bin/date'));
      const cards = sent.map(msg => JSON.stringify(buildCard(msg as Extract<OutgoingMessage, { kind: 'card' }>)));
      expect(cards.join('')).not.toContain('SYNTHETIC_');
      const tags = ['SYNTHETIC_FLAG', 'SYNTHETIC_URL', 'SYNTHETIC_ASSIGN', '/bin/date'];
      expect(tags.map(tag => cards.filter(card => card.includes(tag)).length)).toEqual([0, 0, 0, 1]);
      expect(writes).toEqual([]);
    } finally { close(); }
  });

  it('preserves read-only Codex Ask approval across unrelated activity', async () => {
    const { id, fixture, sent, close } = await nativeHost();
    try {
      fixture.show('A', codexCommand);
      await hook('codex', 'permission-request', cx, id);
      await until(() => expect(sent).toHaveLength(1));
      const current = () => d.sessions.get('hook:codex:id:cx')?.pending;
      const before = current();
      expect(before).toMatchObject({ local: true });
      await hook('codex', 'post-tool-use', { ...cx, tool_name: 'Read', tool_input: { file_path: '/project/x' } }, id);
      expect(d.permissionRouter.pendingCount()).toBe(1);
      expect(current()).toEqual(before);
    } finally { close(); }
  });

  it('starts with malformed allowlist and disables native routing', async () => {
    const { sent } = await start(0, true, [{ channel: 'feishu', userId: 42 }]);
    expect(JSON.parse(await hook('codex', 'permission-request', cx, randomUUID()))).toEqual({});
    expect(sent).toEqual([]);
  });

  it('keeps both approvals local when no Feishu user is authorized', async () => {
    const { sent } = await start(0, true, []);
    expect(JSON.parse(await hook('codex', 'permission-request', cx, randomUUID()))).toEqual({});
    expect(JSON.parse(await hook('antigravity', 'permission-request', ag, randomUUID()))).toEqual({ decision: 'ask' });
    expect(sent).toEqual([]);
    expect(d.permissionRouter.pendingCount()).toBe(0);
  });

  it('mirrors the Antigravity command title but keeps ambiguous or incomplete prompts local', async () => {
    const { id, fixture, sent, edits, writes, pick, close } = await nativeHost();
    try {
      fixture.provider = 'ag';
      fixture.show('missing', { detail: null, title: 'Allow this command?' });
      fixture.show('masked', { detail: null, title: '/bin/echo token=PRIVATE_SAMPLE' });
      fixture.show('ambiguous', { options: [{ intent: 'allow_always', id: 'yes' }] });
      fixture.show('subject', { subject: { kind: 'plan' } });
      fixture.show('command', { detail: null, title: '/bin/date -u +%s' });
      await hook('antigravity', 'permission-request', ag, id);
      await until(() => expect(sent).toHaveLength(1));
      expect(JSON.stringify(sent)).toContain('/bin/date -u +%s');
      pick('approve');
      await until(() => expect(edits).toHaveBeenCalledOnce());
      expect(writes.map(w => w.params.itemId)).toEqual(['command']);
    } finally { close(); }
  });

  it('does not relaunch duplicate cards or submit a double click twice', async () => {
    const { id, fixture, sent, edits, writes, pick, close } = await nativeHost();
    try {
      fixture.show('A');
      await hook('codex', 'user-prompt-submit', cx, id);
      await until(() => expect(sent).toHaveLength(1));
      await hook('codex', 'permission-request', cx, id);
      const reads = fixture.reads;
      await until(() => expect(fixture.reads).toBeGreaterThan(reads));
      expect(sent).toHaveLength(1);
      pick('deny');
      pick('approve');
      await until(() => expect(edits).toHaveBeenCalledOnce());
      expect(writes.map(w => w.params.optionId)).toEqual(['no']);
      expect(edits.mock.calls[0][1].title).toContain('Denied');
    } finally { close(); }
  });

  it.each(['local', 'off', 'handback', 'interrupt', 'fence', 'provider', 'disconnect'] as const)('does not answer after %s', async action => {
    const { id, fixture, sent, edits, writes, pick, close } = await nativeHost();
    try {
      fixture.show('A');
      await hook('codex', 'user-prompt-submit', cx, id);
      await until(() => expect(sent).toHaveLength(1));
      const requestId = (sent[0] as Extract<OutgoingMessage, { kind: 'card' }>).buttons![0].id.split(':')[1];
      const ipc = await request({ kind: 'hook.permission.answer', requestId, approved: true }, { socketPath: d.ipcSocketPath });
      expect(ipc.kind).toBe('error');
      if (action === 'off') writeFileSync(join(home, 'config.json'), JSON.stringify({ mode: 'off' }));
      if (action === 'local') fixture.rows = [];
      if (action === 'fence') fixture.fence++;
      if (action === 'provider') fixture.provider = 'other';
      if (action === 'disconnect') close();
      if (action === 'interrupt') await hook('codex', 'interrupt', cx, id);
      pick(action === 'handback' ? 'handback' : 'approve');
      await until(() => expect(edits).toHaveBeenCalledOnce());
      expect(edits.mock.calls[0][1].title).not.toContain('Allowed');
      expect(writes).toEqual([]);
      expect(d.permissionRouter.pendingCount()).toBe(0);
    } finally { if (action !== 'disconnect') close(); }
  });
});
