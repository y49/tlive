import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { buildCard } from '../../../adapters/im/feishu.js';
import { newHome } from '../../__tests__/temp-home.js';
import { until } from '../../__tests__/wait.js';
import { bootstrapDaemon, type DaemonHandle } from '../bootstrap.js';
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

async function start(grace = 0) {
  home = newHome();
  const sent: OutgoingMessage[] = [];
  let inbound: (e: IncomingEnvelope) => void;
  const adapter: IMAdapter = {
    channel: 'feishu', async start() {}, async stop() {}, isConnected: () => 'connected',
    async send(msg) { sent.push(msg); return { messageId: String(sent.length) }; },
    async edit() {}, onInbound(cb) { inbound = cb; },
  };
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    mode: 'full', daemon: { autoStart: false }, codex: { companion: false }, web: { enabled: false },
    approvals: { continueGraceSec: grace }, adapters: { feishu: { chatId: 'demo' } },
  }));
  d = await bootstrapDaemon({ home, imAdapters: [adapter], sweepMs: 25 });
  const click = (text: string) => inbound({ channel: 'feishu', userId: 'u', messageId: 'm', chatId: 'demo', ts: 1, text });
  return { sent, adapter, click };
}

function hook(vendor: 'codex' | 'antigravity', event: string, raw: object): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [cli, 'hook', '--' + vendor, event], {
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TLIVE_HOME: home, HOME: home }, timeout: 7000,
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
  const text = 'token=PRIVATE_SAMPLE Bearer SECOND_SAMPLE';
  await hook('codex', 'stop', { ...cx, last_assistant_message: text });
  await until(() => expect(sent).toHaveLength(1));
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
