// src/kernel/permission/approval-renderer.ts
//
// Vendor-neutral approval-card renderer. Pure function: normalized request →
// { title, body } markdown-ish text destined for OutgoingMessage.card.body
// (does NOT touch the frozen im-adapter contract). Renders diffs/commands,
// flags risky shell patterns, masks secrets. Shared by IM (M5) and web (M6).
// MUST NOT reference any CC/Codex-specific field or path.
//
// Secret masking covers key=value / URL params / Bearer headers / JSON secret-values.
// Sensitive-path flagging (.env/.ssh/*.key) and high-entropy long-string masking are
// deliberately out of scope (trusted-user audience).

import { riskHits } from './risk.js';

export interface RenderRequest {
  toolName: string;
  input: unknown;
  reviewCwd?: string;
}

/** Mask secret-looking substrings. Best-effort; conservative patterns only. */
export function maskSecrets(s: string): string {
  // Shell 先拼接续行再解释参数。只有发现敏感信息时才使用拼接后的预览。
  const joined = s.replace(/\\\r?\n/g, '');
  if (joined !== s) {
    const masked = maskValues(joined);
    if (masked !== joined) return masked;
  }
  return maskValues(s);
}

function maskValues(s: string): string {
  // 先处理完整 JSON 和 Bearer，再处理赋值，避免只遮掉 Authorization=Bearer 的前半段。
  // 用前瞻检查字段名，避免重复关键字或长连字符让正则反复回溯。
  return s
    // 只检查 URL 的 authority，路径、查询中的 @ 不属于登录信息。
    .replace(/(:\/\/)[^\s/?#]+@/g, '$1***@')
    // 选项名完整匹配。值由不重叠的引号片段、转义字符和普通字符组成。
    .replace(/(?<![\w-])(--?(?:password|passwd|passphrase|pass|token|(?:(?:api|private|access|secret)[_-]?)?key|(?:access|auth|refresh|api|bearer)[_-]?token|secret|client[_-]?secret|auth|user|proxy-user)["']?(?:\s*=\s*|\s+))(?:Bearer\s+)?(?:"(?:\\.|[^"\\])*(?:"|$)|'[^']*(?:'|$)|\\.|[^\s"'\\])+/gi, '$1***')
    .replace(/("(?=[\w-]*(?:token|key|secret|password|passwd|auth))[\w-]+"\s*:\s*")(?:\\.|[^"\\])+/gi, '$1***')
    .replace(/\b(Bearer\s+)[^\s"']+/gi, '$1***')
    .replace(/(?<![\w-])((?=[\w-]*(?:token|key|secret|password|passwd|auth))[\w-]+\s*=\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s&]+)/gi, '$1***')
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{16,}/g, '***');
}

/** 命中的高危模式点名(而非笼统"risky"),让审批者一眼看到危险在哪。
 *  模式清单在 risk.ts —— 与 PolicyEngine 的 never-auto-allow 守卫共用一份,
 *  确保"卡上标红的"和"任何模式都拒绝自动放行的"永远是同一个集合。 */
function riskFlag(command: string): string {
  const hits = riskHits(command);
  return hits.length ? `\n⚠️ **Risky** — ${hits.join(', ')}` : '';
}

/** Break triple-backtick runs so agent-controlled content can't close or forge
 *  a Markdown code fence (approval-card spoofing: hide the real command behind
 *  a fake fence). Zero-width joiner keeps it visually intact. */
function fenceSafe(s: string): string {
  return s.replace(/```/g, '`​``');
}
/** Neutralize backticks for an inline `code` span (a stray one breaks out). */
function inlineSafe(s: string): string {
  return s.replace(/`/g, "'");
}

function str(input: unknown, key: string): string | undefined {
  const v = (input as Record<string, unknown> | null)?.[key];
  return typeof v === 'string' ? v : undefined;
}

export function renderApprovalCard(req: RenderRequest): { title: string; body: string; incomplete?: boolean } {
  const { toolName, input } = req;
  const title = toolName;
  // 以渲染时实际发生的信息损失为准，不在路由层重复猜测长度和脱敏规则。
  let incomplete = false;
  const mask = (value: string) => {
    const safe = maskSecrets(value);
    if (safe !== value || /[\0\r\u202a-\u202e\u2066-\u2069]/.test(value)) incomplete = true;
    return safe;
  };
  const secretKey = /token|key|secret|password|passwd|auth/i;
  // 在 JSON 转义之前按原值脱敏，包含嵌套数组和带空格的引号赋值。
  const json = (value: unknown) => JSON.stringify(value, (key, v) => {
    // JSON.stringify 的 replacer 无法改写键名，键本身含凭据时隐藏整个对象。
    if (secretKey.test(key) || (v && typeof v === 'object' && !Array.isArray(v)
      && Object.keys(v).some(k => mask(k) !== k))) {
      incomplete = true;
      return '***';
    }
    return typeof v === 'string' ? mask(v) : v;
  });
  const clip = (value: string, limit: number) => {
    if (value.length <= limit) return value;
    incomplete = true;
    return value.slice(0, limit) + '… [truncated]';
  };
  const inline = (value: string) => {
    if (/[\n`]/.test(value)) incomplete = true;
    return inlineSafe(mask(value)).replace(/[\r\n]/g, ' ');
  };
  const pathText = (path: string) => {
    if (req.reviewCwd !== undefined && !/^(?:\/|[A-Za-z]:[\\/])/.test(path)) incomplete = true;
    return inline(path);
  };
  const card = (body: string) => ({ title, body, ...(incomplete ? { incomplete: true } : {}) });
  switch (toolName) {
    case 'Orca': {
      const detail = str(input, 'detail') ?? '';
      const cwd = pathText(str(input, 'cwd') ?? '');
      return card('\n\nWorkspace: `' + cwd + '`\n\n```text\n' + fenceSafe(mask(detail)) + '\n```' + riskFlag(detail));
    }
    case 'MultiEdit':
    case 'Edit':
    case 'Write': {
      const fp = pathText(str(input, 'file_path') ?? '(unknown)');
      const options = (input as { options?: unknown } | null)?.options;
      const detail = options ? '\n' + clip(inline(json(options)), 300) : '';
      const path = (toolName === 'Write' ? 'Write to ' : '') + '`' + fp + '`' + detail;
      if (toolName === 'Write' || toolName === 'MultiEdit') {
        const multi = toolName === 'MultiEdit';
        const value = multi ? json((input as { edits?: unknown } | null)?.edits ?? []) : str(input, 'content') ?? '';
        const content = clip(fenceSafe(mask(value)), multi ? 1500 : 800);
        return card(`\n${path}\n\n\`\`\`\n${content}\n\`\`\``);
      }
      const before = fenceSafe(mask(str(input, 'old_string') ?? '')).replace(/^/gm, '- ');
      const after = fenceSafe(mask(str(input, 'new_string') ?? '')).replace(/^/gm, '+ ');
      // 长旧文不能挤掉全部新文，短的一侧把剩余空间留给另一侧。
      const left = Math.max(749, 1499 - after.length);
      const diff = clip(before, left) + '\n' + clip(after, 1499 - Math.min(before.length, left));
      return card(`\n${path}\n\n\`\`\`diff\n${diff}\n\`\`\``);
    }
    case 'NotebookEdit': {
      const fp = inlineSafe(str(input, 'notebook_path') ?? '(unknown)');
      const src = fenceSafe(maskSecrets(str(input, 'new_source') ?? '')).slice(0, 800);
      return { title, body: `\nNotebook \`${fp}\`\n\n\`\`\`\n${src}\n\`\`\`` };
    }
    case 'Bash': {
      const cmd = str(input, 'command') ?? '';
      // Codex commandExecution approvals carry `reason` (not `description`) —
      // fall back to it so the command's rationale shows on the card. CC's Bash
      // input has no `reason`, so this only ever fires for Codex.
      const desc = str(input, 'description') ?? str(input, 'reason');
      // B 全留白:标题后空行(前导 \n) + 描述后空行 + 风险行空开。
      // 无 desc 时前导 \n\n(否则单 \n 被 fence 前 trim 吃掉,标题后无空行)。
      const cwd = req.reviewCwd === undefined ? '' : 'Working directory: `' + pathText(str(input, 'cwd') ?? req.reviewCwd) + '`\n\n';
      const why = desc ? `\n*${inlineSafe(mask(desc))}*\n\n` : '\n\n';
      return card(`${why}${cwd}\`\`\`bash\n${fenceSafe(mask(cmd))}\n\`\`\`${riskFlag(cmd)}`);
    }
    case 'apply_patch': {
      const patch = fenceSafe(maskSecrets(str(input, 'command') ?? '')).slice(0, 1500);
      return { title, body: `\n\n\`\`\`diff\n${patch}\n\`\`\`` };
    }
    default: {
      // 未知/MCP 工具:键值摘要比裸 JSON 可读得多;值截断,防长文淹没卡片
      const obj = (input ?? {}) as Record<string, unknown>;
      const entries = Object.entries(obj);
      const typed = req.reviewCwd !== undefined && toolName.startsWith('mcp:');
      if (entries.length > 8) incomplete = true;
      const lines = entries
        .slice(0, 8)
        .map(([k, v]) => {
          const sensitive = secretKey.test(k);
          if (sensitive) incomplete = true;
          // 按原始文本限长，再用 JSON 区分字符串与同形的布尔、数字和 null。
          const raw = sensitive ? '***' : typeof v === 'string' ? mask(v) : json(v);
          const val = clip(raw ?? '', 120);
          if (typed) return `${JSON.stringify(mask(k))}: ${typeof v === 'string' ? JSON.stringify(val) : val}`;
          return `${inline(k)}: ${inline(val)}`;
        });
      if (entries.length > 8) lines.push('… [truncated]');
      const body = lines.length ? clip(fenceSafe(lines.join('\n')), 500) : '(no input)';
      return card(`\n\n\`\`\`\n${body}\n\`\`\``);
    }
  }
}

/** One line naming what a tool call actually is, for a desktop notification.
 *  Deliberately NOT renderApprovalCard: that builds markdown with diff fences
 *  for an IM card, while a desktop body is clipped to about two lines by the
 *  notification server. So this carries the SHAPE of the call — tool plus one
 *  target — never its payload.
 *
 *  No masking and no truncation here on purpose: renderWaiting applies both to
 *  every notice body it renders, whatever the source, so a future detail
 *  source cannot forget them. */
export function summarizeToolCall(toolName: string, input: unknown): string {
  const one = (s: string): string => s.replace(/\s+/g, ' ').trim();
  const base = (p: string): string => one(p).split(/[\\/]/).pop() ?? '';
  const target = ((): string => {
    switch (toolName) {
      case 'Bash': return one(str(input, 'command') ?? '');
      case 'Edit': case 'Write': case 'Read': return base(str(input, 'file_path') ?? '');
      case 'NotebookEdit': return base(str(input, 'notebook_path') ?? '');
      case 'Glob': case 'Grep': return one(str(input, 'pattern') ?? '');
      case 'apply_patch': {
        const m = /^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$/m.exec(str(input, 'command') ?? '');
        return m ? base(m[1]!) : '';
      }
      case 'WebFetch': {
        const u = one(str(input, 'url') ?? '');
        try { return new URL(u).host; } catch { return u; }
      }
      case 'Task': return one(str(input, 'description') ?? '');
      case 'AskUserQuestion': {
        // The header exists to be a short label — it is what the question is
        // ABOUT, which is exactly the one line wanted here. Without one, the
        // question text itself; the renderer caps the length either way.
        const q = (input as { questions?: Array<{ question?: string; header?: string }> } | null)?.questions?.[0];
        return one(q?.header ?? q?.question ?? '');
      }
      default: return '';
    }
  })();
  return target ? `${toolName} · ${target}` : toolName;
}
