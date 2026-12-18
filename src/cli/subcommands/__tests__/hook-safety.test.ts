import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runHook } from '../hook.js';
import { parseHookInput } from '../../../kernel/hook/normalizer.js';
import { decide } from '../../../kernel/permission/policy-engine.js';

const { request, loadConfig } = vi.hoisted(() => ({ request: vi.fn(), loadConfig: vi.fn() }));
vi.mock('../../../kernel/ipc/client.js', () => ({ request }));
vi.mock('../../../kernel/config/loader.js', () => ({ loadConfig }));

describe('vendor hook safety', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    loadConfig.mockReturnValue({ mode: 'full' });
    request.mockResolvedValue({ kind: 'hook.permission.result', decision: 'defer' });
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.stubEnv('TLIVE_SESSION', 'wrapped');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function invoke(vendor: string, event: string, data: object = {}) {
    const id = vendor === 'codex' ? { session_id: 's' } : { conversationId: 's' };
    vi.spyOn(process.stdin, Symbol.asyncIterator).mockImplementation(async function* () {
      yield Buffer.from(JSON.stringify({ cwd: '/work', ...id, ...data }));
    });
    await runHook(['--' + vendor, event]);
    return request.mock.calls[0]?.[0];
  }

  it.each(['off', 'notify'])('defers to native approval in %s', async mode => {
    loadConfig.mockReturnValue({ mode });
    await invoke('antigravity', 'permission-request');
    expect(process.stdout.write).toHaveBeenCalledWith('{"decision":"ask"}');
    expect(request).not.toHaveBeenCalled();
  });

  it.each(['codex', 'antigravity'])('requests immediate synchronous approval for %s', async vendor => {
    expect(await invoke(vendor, 'permission-request')).toMatchObject({ kind: 'hook.permission.request', graceSec: 0, syncOnly: true });
  });

  it.each(['codex', 'antigravity'])('reports %s cancellation without a completion', async vendor => {
    expect(await invoke(vendor, vendor === 'codex' ? 'interrupt' : 'stop', { terminationReason: 'USER_CANCELED' }))
      .toEqual({ kind: 'hook.cancel', vendor, sessionId: 's', cwd: '/work', wrappedId: 'wrapped' });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each(['ERROR', 'MAX_INVOCATIONS', 'MAX_FORCED_INVOCATIONS', 'MAX_TOKEN_BUDGET_EXCEEDED'])('only reports the %s category', async terminationReason => {
    const sent = await invoke('antigravity', 'stop', { terminationReason, error: 'private-detail' });
    expect(sent).toMatchObject({ kind: 'hook.notify', sessionError: { text: terminationReason, transient: false } });
    expect(JSON.stringify(sent)).not.toContain('private-detail');
  });

  it.each([{ terminationReason: 'NEW_REASON' }, {}, { terminationReason: 'NO_TOOL_CALL', fullyIdle: false }])('uses a neutral ending for %j', async input => {
    expect(await invoke('antigravity', 'stop', input)).toMatchObject({ kind: 'hook.continue.request', turnEnded: true });
  });

  it('ignores a non-string last assistant message', async () => {
    expect(await invoke('codex', 'stop', { last_assistant_message: {} })).not.toHaveProperty('lastMessage');
  });
});

describe('normalized inputs under safe auto-approval', () => {
  it.each([
    { name: 'call_mcp_tool', args: { ServerName: 'test', ToolName: 'exec' } },
    { name: 'run_command', args: {} },
    { name: 'edit_file', args: { Path: '/app/x', Edits: [] } },
    { name: 'multi_replace_file_content', args: {} },
    { name: 'write_file', args: { Path: '/app/x' } },
    { name: 'write_file', args: { Path: '/app/x', TargetFile: '/app/.env', Content: '' } },
    { name: 'edit_file', args: { Path: '/app/x', Target: 'old' } },
    { name: 'Bash', args: { command: 'ls' } },
  ])('asks for ambiguous/unsupported %j', toolCall => {
    const req = parseHookInput('permission-request', { toolCall }, 'antigravity');
    if (req.event !== 'approval-request') throw new Error('missing approval');
    expect(decide(req, { trustUntilRevoked: false, autoApprove: 'safe' }).decision).toBe('ask');
  });

  it('asks for unparsed Codex patches', () => {
    const req = parseHookInput('permission-request', { tool_name: 'apply_patch', tool_input: { command: '*** Update File: .env' } }, 'codex');
    if (req.event !== 'approval-request') throw new Error('missing approval');
    expect(decide(req, { trustUntilRevoked: false, autoApprove: 'safe' }).decision).toBe('ask');
  });
});
