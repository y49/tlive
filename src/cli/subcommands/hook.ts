// src/cli/subcommands/hook.ts
//
// Thin shim invoked by Claude's hook system.
// Reads hook JSON from stdin, forwards to daemon via IPC, writes decision to stdout.
//
// Security default: if daemon is unreachable or no binding exists (defer),
// output {} and exit 0 → Claude falls back to local TUI permission prompt.

import { openSync, readSync, fstatSync, closeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { request } from '../../kernel/ipc/client.js';
import {
  HOOK_EVENT_NAMES,
  parseHookInput,
  permissionRequestDecisionOut,
  antigravityPreToolUseDecisionOut,
  sessionStartOut,
  effectiveMode,
  type HookEventName,
  type HookVendor,
  type MonitorEvent,
  type ShimMode,
} from '../../kernel/hook/normalizer.js';
import { loadConfig } from '../../kernel/config/loader.js';
import { spawnDaemonDetached } from '../../kernel/daemon/spawn.js';
import { approvalWindow } from '../../kernel/config/window.js';

/** session-start 时 daemon 不在 → 自动拉起(fire-and-forget,绝不阻塞 shim)。
 *  config daemon.autoStart !== false 才启用(默认开:装了 hooks 即想让 tlive 活着)。 */
export function maybeAutoStartDaemon(
  home: string,
  spawnFn: (home: string) => number | null = spawnDaemonDetached,
): boolean {
  try {
    const cfg = loadConfig(home);
    if (cfg.daemon?.autoStart === false) return false;
    spawnFn(home);
    return true;
  } catch {
    return false; // 任何失败都静默:本次事件丢了没关系,下次 daemon 已在
  }
}

/** The agent process that spawned this hook, from the environment it exports.
 *  Claude Code exports CLAUDE_PID to every hook and Bash command (verified on
 *  2.1.226); Codex hooks are retired, so there is one variable to read today
 *  and this is the seam where a second vendor's would join.
 *
 *  Reported to the daemon on every monitoring event so a session that dies
 *  without firing SessionEnd (kill -9, crash, terminal closed hard) can still
 *  be reaped by the liveness sweep. Anything unparseable — or a 0, which
 *  process.kill would aim at the whole process group — yields undefined, and
 *  the session simply stays unsweepable, exactly as it is today. */
export function agentPidFromEnv(env: NodeJS.ProcessEnv): number | undefined {
  const pid = Number(env.CLAUDE_PID);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

/** A session with no terminal dialog at all: `claude -p` (`sdk-cli`) or an
 *  Agent SDK host (`sdk-ts`, `sdk-py`), whose prompts belong to the host
 *  program or to nobody. Claude Code puts the entrypoint in its hooks'
 *  environment; the hook payload carries nothing equivalent. Absent — Codex,
 *  or an interactive session (`cli`) — is not headless. */
export function headlessFromEnv(env: NodeJS.ProcessEnv): boolean {
  return env.CLAUDE_CODE_ENTRYPOINT?.startsWith('sdk-') ?? false;
}

async function readStdin(): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  const s = Buffer.concat(chunks).toString('utf-8').trim();
  try { return s ? JSON.parse(s) : {}; } catch { return {}; }
}

// Generated from the canonical event list so it can never drift again
// (the old hand-written line had already lost subagent-start/subagent-stop).
const USAGE = `Usage: tlive hook [--codex|--antigravity] <${HOOK_EVENT_NAMES.join('|')}>\n       tlive hook --codex interrupt\n`;

/** 从 Antigravity transcript.jsonl 尾部提取本轮最后一条模型回复正文。
 *  只读末尾 256 KB,遇到本轮的 USER_INPUT 即停止,永不抛错影响 hook 退出。 */
export function readAntigravityLastMessage(transcriptPath?: string): string | undefined {
  if (!transcriptPath) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(transcriptPath, 'r');
    const size = fstatSync(fd).size;
    if (size <= 0) return undefined;
    const maxBytes = 256 * 1024;
    const start = Math.max(0, size - maxBytes);
    const len = size - start;
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = readSync(fd, buf, 0, len, start);
    const text = buf.subarray(0, bytesRead).toString('utf-8');
    const lines = text.split('\n');
    // 从文件中间截断时,首行可能不完整,直接跳过
    const firstIdx = start > 0 ? 1 : 0;
    for (let i = lines.length - 1; i >= firstIdx; i--) {
      const line = lines[i]?.trim();
      if (!line) continue;
      let entry: { source?: unknown; type?: unknown; content?: unknown };
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry.type === 'USER_INPUT') break;
      if (entry.source === 'MODEL' && entry.type === 'PLANNER_RESPONSE' && typeof entry.content === 'string') {
        const trimmed = entry.content.trim();
        if (trimmed) return trimmed;
      }
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

// 窗口计算已下沉到 config 层(三方共用,见 kernel/config/window.ts);
// 保留 re-export 以免动既有调用点。
export { approvalWindow };

/** Budget for the observational hooks — everything except permission-request
 *  (its own approval window) and stop (async, off the terminal's clock).
 *
 *  These run synchronously: CC waits for the hook process to exit before it
 *  continues, and post-tool-use fires on EVERY tool call. So this number is a
 *  direct tax on the terminal whenever the daemon is slow to answer. A healthy
 *  local socket round trip is sub-millisecond, so this stays generous by three
 *  orders of magnitude while capping an unresponsive daemon's damage at ~1.5s per
 *  event. The trade-off is explicit: raising it buys delivery of monitoring
 *  events (which carry no decision) at the cost of terminal responsiveness, and
 *  a dropped monitoring event is always the cheaper loss. Note a MISSING daemon
 *  costs nothing either way — the connect fails immediately; only a daemon that
 *  accepts and then stalls can spend this budget. */
export const OBSERVE_IPC_TIMEOUT_MS = 1_500;

/** 续跑窗口(秒):async Stop hook 在后台等回复的时长。默认 1800(30min);
 *  async 不占终端,所以窗口可以很长。clamp [30, 86400]。 */
export function continueWindow(approvals?: { continueWindowSec?: number }): number {
  return Math.min(Math.max(approvals?.continueWindowSec ?? 1800, 30), 86_400);
}

/** Mode posture gate (see ShimMode). Returns the stdout to write *and stop* for a
 *  disabled/notify short-circuit, or null to proceed with normal handling.
 *  - off    → '{}' for EVERY event: tlive does nothing (no gating, no IPC, no autostart).
 *  - notify → '{}' for permission-request ONLY: the one gating hook is silenced so
 *             tlive can never hold/block an approval (it falls through to CC-native);
 *             every monitoring/notification hook still runs.
 *  - full   → null everywhere: current behaviour (remote approval + monitoring). */
export function modeShortCircuit(mode: ShimMode, event: HookEventName | 'interrupt'): string | null {
  if (mode === 'off') return '{}';
  if (mode === 'notify' && event === 'permission-request') return '{}';
  return null;
}

/** Read the posture from config. Default 'notify' — a freshly-installed tlive
 *  observes + notifies but never intercepts a permission decision until the user
 *  opts into 'full' (via /tlive:setup or `tlive mode full`). Unreadable config or
 *  an unknown value falls back to the safe 'notify'. */
function readMode(home: string): ShimMode {
  try {
    return effectiveMode(loadConfig(home).mode);
  } catch {
    return 'notify';
  }
}

export function parseHookArgs(argv: string[]): { event?: HookEventName | 'interrupt'; vendor: HookVendor } {
  const vendor: HookVendor = argv.includes('--antigravity')
    ? 'antigravity'
    : argv.includes('--codex')
    ? 'codex'
    : 'claude';
  const event = argv.find((a) => !a.startsWith('--')) as HookEventName | 'interrupt' | undefined;
  return { event, vendor };
}

/** Wire fields for a local-waiting notice.
 *
 *  `permissionPrompt` is a deliberate duplicate of `localWaiting: 'approval'`,
 *  and the only reason it still exists: the shim and the daemon ship together
 *  but do NOT update together — the daemon is long-running and nothing restarts
 *  it on upgrade, so every build opens a window of new shim talking to old
 *  daemon. An older daemon reads only the boolean, so dropping it would take
 *  the desktop toast and dashboard card away from every native permission
 *  dialog in `notify`, the default rung, until someone happened to run
 *  `tlive stop; tlive start`. Silent, and on the most common path there is.
 *
 *  The newer kinds deliberately do NOT set it: an older daemon would run its
 *  permission chain for them, asking gates that cannot apply, and a teammate's
 *  relayed approval would come out suppressed in a holding rung — worse than
 *  the silence it already has there. Drop this field once daemons older than
 *  the release that introduced `localWaiting` are not a concern. */
export function localWaitingFields(w?: 'approval' | 'relayed-approval' | 'question' | 'elsewhere'):
  { permissionPrompt?: true; localWaiting?: 'approval' | 'relayed-approval' | 'question' | 'elsewhere' } {
  if (!w) return {};
  return w === 'approval' ? { permissionPrompt: true, localWaiting: w } : { localWaiting: w };
}

export async function runHook(argv: string[]): Promise<void> {
  const { event, vendor } = parseHookArgs(argv);
  if (!event || (event === 'interrupt' && vendor !== 'codex')) {
    process.stderr.write(USAGE);
    process.exit(1);
  }

  const agy = vendor === 'antigravity';
  const vendorField = vendor !== 'claude' ? { vendor } : {};
  // Antigravity 同步 hook 兜底输出:Stop 必须为 {"decision":""},PreToolUse 必须为 {"decision":"ask"} 防止误放行
  const fallbackOut = (): string => {
    if (!agy) return '{}';
    if (event === 'stop') return '{"decision":""}';
    if (event === 'permission-request') return '{"decision":"ask"}';
    return '{}';
  };

  // Posture gate FIRST — before reading stdin / any IPC / daemon autostart. In
  // 'notify' (default) a permission-request never reaches the hold logic below;
  // in 'off' nothing runs at all. This is why "notify mode" can't hang anything:
  // the gating hook is short-circuited to a pass-through {} before it can hold.
  const home = process.env.TLIVE_HOME ?? join(homedir(), '.tlive');
  const mode = readMode(home);
  const short = modeShortCircuit(mode, event);
  if (short !== null) {
    process.stdout.write(fallbackOut());
    return;
  }

  try {
    const raw = await readStdin();
    const rawObj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;

    // Antigravity PreInvocation 在单轮多次工具调用前都会触发;仅 invocationNum === 0 视为新一轮用户输入
    if (agy && event === 'user-prompt-submit' && typeof rawObj.invocationNum === 'number' && rawObj.invocationNum > 0) {
      process.stdout.write('{}');
      return;
    }

    // Codex Interrupt 只复用 Stop 的会话字段，不加入 Claude 插件事件表。
    const n = parseHookInput(event === 'interrupt' ? 'stop' : event, raw, vendor);
    // Inherited from a `tlive run` pty (like $TMUX): routes this hook's traffic
    // to that exact session card, so several wrapped sessions can share one cwd.
    const wrappedId = process.env.TLIVE_SESSION;
    // The agent process that spawned this hook — its liveness is the only
    // retirement path a hook session has that doesn't depend on a hook firing.
    const agentPid = agentPidFromEnv(process.env);
    // 只用宿主给原生聊天注入的身份，不用目录、标题或最近活跃会话推断。
    const orca = vendor !== 'claude' && process.env.ORCA_STRUCTURED_SESSION === '1'
      ? { orcaSessionId: process.env.ORCA_AGENT_SESSION_ID ?? '' } : {};

    if (event === 'interrupt' || (agy && event === 'stop' && rawObj.terminationReason === 'USER_CANCELED')) {
      await request(
        { kind: 'hook.cancel', cwd: n.cwd, sessionId: n.sessionId, vendor, ...(wrappedId ? { wrappedId } : {}) },
        { timeoutMs: OBSERVE_IPC_TIMEOUT_MS },
      ).catch(() => undefined);
      process.stdout.write(fallbackOut());
      return;
    }

    if (event === 'permission-request') {
      // Codex 和 Antigravity 均在本地审批前同步等待，需立即发卡并支持交还本地。
      const approvals = (() => {
        try { return loadConfig(process.env.TLIVE_HOME ?? join(homedir(), '.tlive')).approvals; } catch { return undefined; }
      })();
      const win = approvalWindow(approvals);
      const timeoutSec = agy ? Math.min(win.timeoutSec, 3540) : win.timeoutSec;
      const ipcMs = agy ? (timeoutSec + 30) * 1000 : win.ipcMs;
      const a = n as Extract<typeof n, { event: 'approval-request' }>;
      const r = await request(
        {
          kind: 'hook.permission.request', ...orca,
          cwd: a.cwd,
          sessionId: a.sessionId,
          toolName: a.toolName,
          input: a.input,
          permissionMode: a.permissionMode,
          timeoutSec,
          ...(a.agentId ? { agentId: a.agentId } : {}),
          ...(headlessFromEnv(process.env) ? { headless: true } : {}),
          ...(wrappedId ? { wrappedId } : {}),
          ...(vendor !== 'claude' ? { graceSec: 0, syncOnly: true } : {}),
          ...vendorField,
        },
        { timeoutMs: ipcMs },
      );
      const decision = r.kind === 'hook.permission.result' ? r.decision : 'defer';
      const message = r.kind === 'hook.permission.result' ? r.message : undefined;
      const updatedInput = r.kind === 'hook.permission.result' ? r.updatedInput : undefined;
      const explicitlyApproved = r.kind === 'hook.permission.result' && r.explicitlyApproved === true;
      process.stdout.write(JSON.stringify(
        agy ? antigravityPreToolUseDecisionOut(decision, message, explicitlyApproved) : permissionRequestDecisionOut(decision, message, updatedInput),
      ));
      return;
    }

    if (event === 'notification' || event === 'post-tool-use-failure' || event === 'stop-failure') {
      const att = n as { cwd: string; sessionId: string; message: string; droppable?: boolean; localWaiting?: 'approval' | 'relayed-approval' | 'question' | 'elsewhere'; sessionError?: { text: string; transient: boolean } };
      const level = event === 'notification' ? 'info' : 'error';
      await request(
        { kind: 'hook.notify', cwd: att.cwd, sessionId: att.sessionId, level, message: att.message, ...(wrappedId ? { wrappedId } : {}), ...(agentPid ? { agentPid } : {}), ...(att.droppable ? { droppable: true } : {}), ...localWaitingFields(att.localWaiting), ...(att.sessionError ? { sessionError: att.sessionError } : {}), ...vendorField },
        { timeoutMs: OBSERVE_IPC_TIMEOUT_MS },
      ).catch(() => undefined);
      process.stdout.write('{}');
      return;
    }

    if (event === 'stop') {
      const att = n as { cwd: string; sessionId: string; message: string; lastMessage?: string };
      // Antigravity 同步 Stop 处理:区分用户主动取消 / 报错终止 / 正常完成
      if (agy) {
        const termReason = typeof rawObj.terminationReason === 'string' ? rawObj.terminationReason : '';
        if (['ERROR', 'MAX_INVOCATIONS', 'MAX_FORCED_INVOCATIONS', 'MAX_TOKEN_BUDGET_EXCEEDED'].includes(termReason)) {
          await request(
            {
              kind: 'hook.notify',
              cwd: att.cwd,
              sessionId: att.sessionId,
              level: 'error',
              message: `session error: ${termReason}`,
              sessionError: { text: termReason, transient: false },
              ...(wrappedId ? { wrappedId } : {}),
              ...vendorField,
            },
            { timeoutMs: OBSERVE_IPC_TIMEOUT_MS },
          ).catch(() => undefined);
          process.stdout.write('{"decision":""}');
          return;
        }
        const transcriptPath = typeof rawObj.transcriptPath === 'string' ? rawObj.transcriptPath : undefined;
        const lastMessage = att.lastMessage ?? readAntigravityLastMessage(transcriptPath);
        await request(
          {
            kind: 'hook.continue.request',
            cwd: att.cwd,
            sessionId: att.sessionId,
            context: att.message,
            ...(lastMessage ? { lastMessage } : {}),
            ...(wrappedId ? { wrappedId } : {}),
            fireAndForget: true,
            ...(termReason !== 'NO_TOOL_CALL' || rawObj.fullyIdle === false ? { turnEnded: true } : {}),
            ...vendorField,
          },
          { timeoutMs: OBSERVE_IPC_TIMEOUT_MS },
        ).catch(() => undefined);
        process.stdout.write('{"decision":""}');
        return;
      }

      // Codex 结束后异步题仍可等待回复，带上 Orca 身份以便最后一次核对。
      if (vendor === 'codex') {
        await request(
          {
            kind: 'hook.continue.request', ...orca,
            cwd: att.cwd,
            sessionId: att.sessionId,
            context: att.message,
            ...(att.lastMessage ? { lastMessage: att.lastMessage } : {}),
            ...(wrappedId ? { wrappedId } : {}),
            fireAndForget: true,
            ...vendorField,
          },
          { timeoutMs: OBSERVE_IPC_TIMEOUT_MS },
        ).catch(() => undefined);
        process.stdout.write('{}');
        return;
      }

      // async Stop hook(插件配 async:true+asyncRewake:true):CC 不等本进程,turn
      // 立即结束(键盘前零卡);本进程在后台等 daemon 的续跑回复。
      // Hook-resumed turns must report completion and accept another remote reply.
      // Waiting does not create a loop: only an explicit reply below exits 2;
      // timeout or unavailable daemon exits 0 without waking the session.
      const approvals = (() => {
        try { return loadConfig(process.env.TLIVE_HOME ?? join(homedir(), '.tlive')).approvals; } catch { return undefined; }
      })();
      const windowSec = continueWindow(approvals);
      const r = await request(
        {
          kind: 'hook.continue.request',
          cwd: att.cwd,
          sessionId: att.sessionId,
          context: att.message,
          ...(att.lastMessage ? { lastMessage: att.lastMessage } : {}),
          ...(wrappedId ? { wrappedId } : {}),
        },
        { timeoutMs: windowSec * 1000 + 10_000 },
      ).catch(() => null);
      const reply = r && r.kind === 'hook.continue.result' ? r.reply : null;
      if (reply) {
        // 续跑注入:exit 2 + reason 到 stderr → asyncRewake 唤醒会话继续。
        process.stderr.write(reply);
        process.exitCode = 2;
      }
      // 无回复 → exit 0:会话保持停止,不唤醒、不循环。
      return;
    }

    // post-tool-use / user-prompt-submit / session-start / session-end → monitoring
    await request(
      { kind: 'hook.event', event: n as MonitorEvent, ...orca, ...(wrappedId ? { wrappedId } : {}), ...(agentPid ? { agentPid } : {}), ...vendorField },
      { timeoutMs: OBSERVE_IPC_TIMEOUT_MS },
    ).catch(() => {
      if (event === 'session-start') {
        const home = process.env.TLIVE_HOME ?? join(homedir(), '.tlive');
        maybeAutoStartDaemon(home);
      }
    });
    if (event === 'session-start') {
      let configured = true;
      try {
        const cfg = loadConfig(process.env.TLIVE_HOME ?? join(homedir(), '.tlive'));
        configured = Boolean(cfg.adapters.telegram?.token || cfg.adapters.feishu?.appId);
      } catch { /* 读不了按已配置,不打扰 */ }
      process.stdout.write(sessionStartOut(vendor, configured, mode));
    } else {
      process.stdout.write('{}');
    }
  } catch {
    // daemon 不可达/出错 → 安全默认:CC/Codex 返回 {},Antigravity PreToolUse 返回 {"decision":"ask"} 绝不误放行。
    process.stdout.write(fallbackOut());
  }
}
