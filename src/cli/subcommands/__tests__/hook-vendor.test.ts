import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseHookArgs, readAntigravityLastMessage } from '../hook';
import { parseHookInput, antigravityPreToolUseDecisionOut } from '../../../kernel/hook/normalizer';
import { vendorLabel, buildNotifyOnlyCardBody, bootstrapDaemon } from '../../../kernel/daemon/bootstrap';
import { until } from '../../../kernel/__tests__/wait.js';
import { newHome } from '../../../kernel/__tests__/temp-home.js';
import { runStatus } from '../status';
import { request } from '../../../kernel/ipc/client';
import type { IMAdapter, IncomingEnvelope, OutgoingMessage } from '../../../kernel/contracts/im-adapter';

describe('parseHookArgs', () => {
  it('no flag → claude', () => {
    expect(parseHookArgs(['permission-request'])).toEqual({ event: 'permission-request', vendor: 'claude' });
  });
  it('--codex before event', () => {
    expect(parseHookArgs(['--codex', 'permission-request'])).toEqual({ event: 'permission-request', vendor: 'codex' });
  });
  it('--codex 在后', () => {
    expect(parseHookArgs(['stop', '--codex'])).toEqual({ event: 'stop', vendor: 'codex' });
  });
  it('--antigravity before/after event', () => {
    expect(parseHookArgs(['--antigravity', 'stop'])).toEqual({ event: 'stop', vendor: 'antigravity' });
    expect(parseHookArgs(['permission-request', '--antigravity'])).toEqual({ event: 'permission-request', vendor: 'antigravity' });
  });
  it('无事件', () => {
    expect(parseHookArgs(['--codex'])).toEqual({ event: undefined, vendor: 'codex' });
    expect(parseHookArgs(['--antigravity'])).toEqual({ event: undefined, vendor: 'antigravity' });
  });
});

describe('Antigravity hook normalization & output', () => {
  it('normalizes run_command / write_file / edit_file / call_mcp_tool', () => {
    const cmd = parseHookInput('permission-request', {
      conversationId: 'conv-1',
      cwd: '/work/demo',
      toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'npm test', toolSummary: 'Run tests' } },
    }, 'antigravity');
    expect(cmd).toEqual({
      event: 'approval-request',
      cwd: '/work/demo',
      sessionId: 'conv-1',
      toolName: 'Bash',
      input: { command: 'npm test', description: 'Run tests' },
    });

    const wr = parseHookInput('permission-request', {
      conversationId: 'conv-1',
      workspacePaths: ['/work/demo'],
      toolCall: { name: 'write_file', args: { Path: '/work/demo/a.ts', Content: 'export const x = 1;' } },
    }, 'antigravity');
    expect(wr).toEqual({
      event: 'approval-request',
      cwd: '/work/demo',
      sessionId: 'conv-1',
      toolName: 'Write',
      input: { file_path: '/work/demo/a.ts', content: 'export const x = 1;' },
    });

    const ed = parseHookInput('permission-request', {
      conversationId: 'conv-1',
      cwd: '/work/demo',
      toolCall: { name: 'edit_file', args: { Path: '/work/demo/a.ts', Target: 'x = 1', Replacement: 'x = 2' } },
    }, 'antigravity');
    expect(ed).toEqual({
      event: 'approval-request',
      cwd: '/work/demo',
      sessionId: 'conv-1',
      toolName: 'Edit',
      input: { file_path: '/work/demo/a.ts', old_string: 'x = 1', new_string: 'x = 2' },
    });

    const mcp = parseHookInput('permission-request', {
      conversationId: 'conv-1',
      cwd: '/work/demo',
      toolCall: { name: 'call_mcp_tool', args: { ServerName: 'blender', ToolName: 'render', Arguments: { scene: 'main' } } },
    }, 'antigravity');
    expect(mcp).toEqual({
      event: 'approval-request',
      cwd: '/work/demo',
      sessionId: 'conv-1',
      toolName: 'mcp:blender/render',
      input: { scene: 'main' },
    });
  });

  it('maps PreToolUse decisions safely (defer → ask, never silent allow)', () => {
    expect(antigravityPreToolUseDecisionOut('allow')).toEqual({ decision: 'allow' });
    expect(antigravityPreToolUseDecisionOut('deny', 'nope')).toEqual({ decision: 'deny', reason: 'nope' });
    expect(antigravityPreToolUseDecisionOut('defer')).toEqual({ decision: 'ask' });
  });
  it('only converts an explicit approval into auto_approve', () => {
    expect(antigravityPreToolUseDecisionOut('allow', undefined, true)).toEqual({ decision: 'auto_approve' });
    expect(antigravityPreToolUseDecisionOut('deny', 'no', true)).toEqual({ decision: 'deny', reason: 'no' });
    expect(antigravityPreToolUseDecisionOut('defer', undefined, true)).toEqual({ decision: 'ask' });
  });

  it('extracts latest PLANNER_RESPONSE from transcript.jsonl and stops at USER_INPUT', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tlive-agy-transcript-'));
    try {
      const fp = join(dir, 'transcript.jsonl');
      writeFileSync(fp, [
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: '上一轮回复' }),
        JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '新问题' }),
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file' }] }),
        JSON.stringify({ source: 'MODEL', type: 'GENERIC', content: 'tool output' }),
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: '本轮最终回复' }),
      ].join('\n'));
      expect(readAntigravityLastMessage(fp)).toBe('本轮最终回复');

      // 如果本轮只有工具调用没有文本输出,不能错误返回上一轮回复
      const fp2 = join(dir, 'transcript2.jsonl');
      writeFileSync(fp2, [
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: '上一轮回复' }),
        JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '新问题' }),
        JSON.stringify({ source: 'MODEL', type: 'GENERIC', content: 'tool output' }),
      ].join('\n'));
      expect(readAntigravityLastMessage(fp2)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('vendorLabel & fireAndForget daemon flows', () => {
  it('formats vendor labels and notify-only card body', () => {
    expect(vendorLabel('/work/demo', 'claude')).toBeUndefined();
    expect(vendorLabel('/work/demo', 'codex')).toBe('[Codex] demo');
    expect(vendorLabel('/work/demo', 'antigravity')).toBe('[Antigravity] demo');
    expect(buildNotifyOnlyCardBody('Done!')).toBe('\n>! Done!');
    expect(buildNotifyOnlyCardBody('')).toBe('\nTurn completed.');
  });

  it.each([false, true])('companion=%s controls startup and status', async (companion) => {
    const home = newHome();
    writeFileSync(join(home, 'config.json'), JSON.stringify({ web: { enabled: false }, codex: { companion } }));
    const ensureAppServer = vi.fn(async () => null);
    const d = await bootstrapDaemon({ home, ensureAppServer, imAdapters: [] });
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      vi.stubEnv('TLIVE_HOME', home);
      vi.stubEnv('PATH', '/nonexistent');
      await runStatus([]);
      const output = stdout.mock.calls.map(([s]) => s).join('');
      expect.soft(ensureAppServer).toHaveBeenCalledTimes(companion ? 1 : 0);
      expect(output).toContain(companion ? 'codex not on PATH' : 'disabled by configuration');
      if (!companion) expect(output).not.toContain('codex not on PATH');
    } finally {
      stdout.mockRestore();
      vi.unstubAllEnvs();
      await d.shutdown();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('supports fireAndForget stop notify and syncOnly approval via Feishu', async () => {
    const home = newHome();
    let inbound!: (env: IncomingEnvelope) => void;
    const sent: OutgoingMessage[] = [];
    const fakeAdapter: IMAdapter = {
      channel: 'feishu',
      async start() { /* noop */ },
      async stop() { /* noop */ },
      async send(msg) { sent.push(msg); return { messageId: `m-${sent.length}` }; },
      async edit() { /* noop */ },
      onInbound(handler) { inbound = handler; },
      isConnected: () => 'connected',
    };
    writeFileSync(join(home, 'config.json'), JSON.stringify({
      mode: 'full',
      allowedSenders: [{ channel: 'feishu', userId: 'ou_test' }],
      web: { enabled: false },
      codex: { companion: false },
      approvals: { continueGraceSec: 0, approvalGraceSec: 10 },
      adapters: { feishu: { appId: 'a', appSecret: 's', chatId: 'oc_test' } },
    }));
    const d = await bootstrapDaemon({ home, imAdapters: [fakeAdapter] });
    try {
      const st = await request({ kind: 'daemon.status' }, { socketPath: d.ipcSocketPath });
      expect(st.kind === 'daemon.status' && st.codex).toBe('off');

      // fireAndForget Stop 立即返回 reply: null,后台推送带 [Codex] 前缀的纯通知卡片
      const res = await request({
        kind: 'hook.continue.request',
        cwd: '/work/alpha',
        sessionId: 'codex-s1',
        context: 'Turn finished — reply to continue',
        lastMessage: '已修复完成',
        vendor: 'codex',
        fireAndForget: true,
      }, { socketPath: d.ipcSocketPath });
      expect(res).toEqual({ kind: 'hook.continue.result', reply: null });
      await until(() => expect(sent.some((m) => m.kind === 'card' && m.title?.includes('[Codex] alpha'))).toBe(true));
      const stopCard = sent.find((m) => m.kind === 'card' && m.title?.includes('[Codex] alpha'));
      expect(stopCard).toBeDefined();
      expect(stopCard?.kind === 'card' && stopCard.body).toContain('已修复完成');
      expect(stopCard?.kind === 'card' && stopCard.body).not.toContain('Reply to this message to continue');

      // Antigravity syncOnly + graceSec: 0 立即发卡(无需等 10s approvalGraceSec)且带 handback 按钮
      const permPromise = request({
        kind: 'hook.permission.request',
        cwd: '/work/beta',
        sessionId: 'agy-s1',
        toolName: 'Bash',
        input: { command: 'echo hi' },
        vendor: 'antigravity',
        graceSec: 0,
        syncOnly: true,
        timeoutSec: 30,
      }, { socketPath: d.ipcSocketPath });
      await until(() => expect(sent.some((m) => m.kind === 'card' && m.title?.includes('[Antigravity] beta'))).toBe(true));
      const permCard = sent.find((m) => m.kind === 'card' && m.title?.includes('[Antigravity] beta'));
      expect(permCard).toBeDefined();
      const buttons = permCard?.kind === 'card' ? (permCard.buttons ?? []) : [];
      const handbackBtn = buttons.find((b) => b.id.startsWith('handback:'));
      expect(handbackBtn).toBeDefined();
      inbound({ channel: 'feishu', chatId: 'oc_test', userId: 'ou_test', messageId: 'callback', text: handbackBtn!.id, ts: Date.now() });
      const permRes = await permPromise;
      expect(permRes).toEqual({ kind: 'hook.permission.result', decision: 'defer' });
    } finally {
      await d.shutdown();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
