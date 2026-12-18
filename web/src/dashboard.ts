// web/src/dashboard.ts — tlive session dashboard (design: c73ecba6).
// Live monitor + interaction over /ws/events. One card per session with a
// mac-chrome live terminal preview, status pill, PID/path/uptime, and
// mute / copy-link / upload / Terminal actions. Approval + reply stay inline.

import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { FrameType, FrameDecoder, encodeAttach, parseDims } from './frame.js';

const token = new URLSearchParams(location.search).get('token') ?? '';

type Status = 'active' | 'waiting-approval' | 'waiting-input' | 'idle';
interface AskInfo { index: number; total: number; version?: number; question: string; header?: string; options: Array<{ label: string; description?: string }>; multiSelect: boolean }
interface Pending { requestId: string; title: string; body: string; toolName?: string; local?: boolean; syncOnly?: boolean; localReview?: boolean; ask?: AskInfo; seenAt: number; answerKind?: 'approve' | 'answer' }
interface SessionView {
  id: string; label: string; cwd: string;
  kind: 'wrapped' | 'hook'; status: Status;
  lastActivityAt: number; startedAt?: number; lastMessage?: string; lastPrompt?: string;
  activeSubagents?: number;
  pending?: Pending; continueId?: string; muted: boolean; sockPath?: string; pid?: number;
}
/** How long a claim tlive cannot verify keeps the present tense. Past this the
 *  card reports it as an observation with an age rather than a live state. */
const STALE_MS = 5 * 60_000;
const rel = (ms: number): string => {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
};

type Frame =
  | { type: 'session-upsert'; session: SessionView }
  | { type: 'session-remove'; id: string };
type Action =
  | { type: 'handback'; requestId: string }
  | { type: 'approve'; requestId: string; approved: boolean; alwaysAllowTool?: string }
  | { type: 'ask'; requestId: string; version?: number; picks: number[]; text?: string; skip?: boolean; back?: boolean }
  | { type: 'reply'; requestId: string; text: string }
  | { type: 'mute'; id: string; muted: boolean }
  | { type: 'inject'; id: string; text: string };

const sessions = new Map<string, SessionView>();
const grid = document.getElementById('grid') as HTMLElement;
const empty = document.getElementById('empty') as HTMLElement;
const conn = document.getElementById('conn') as HTMLElement;
const count = document.getElementById('count') as HTMLElement;

let ws: WebSocket | null = null;
let retry = 0;

function wsUrl(): string {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${location.host}/ws/events?token=${encodeURIComponent(token)}`;
}
function send(action: Action): void {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(action));
}

function connect(): void {
  const sock = new WebSocket(wsUrl());
  ws = sock;
  sock.onopen = () => { retry = 0; conn.textContent = 'live'; conn.className = 'up'; void reconcile(); };
  sock.onmessage = (ev) => {
    let f: Frame;
    try { f = JSON.parse(String(ev.data)); } catch { return; }
    if (f.type === 'session-upsert') sessions.set(f.session.id, f.session);
    else if (f.type === 'session-remove') sessions.delete(f.id);
    render();
  };
  sock.onclose = () => {
    if (ws === sock) ws = null;
    conn.textContent = 'reconnecting'; conn.className = '';
    retry = Math.min(retry + 1, 6);
    setTimeout(connect, 500 * retry);
  };
  sock.onerror = () => sock.close();
}

// Full reconcile from the REST list (heals ghost cards after a missed remove).
async function reconcile(): Promise<void> {
  try {
    const res = await fetch(`/api/sessions?token=${encodeURIComponent(token)}`);
    if (!res.ok) return;
    const list = (await res.json()) as SessionView[];
    const ids = new Set(list.map((s) => s.id));
    for (const s of list) sessions.set(s.id, s);
    for (const id of [...sessions.keys()]) if (!ids.has(id)) sessions.delete(id);
    render();
  } catch { /* ws will populate */ }
}

// ---- helpers ----------------------------------------------------------------
function esc(t: string): string { const d = document.createElement('div'); d.textContent = t; return d.innerHTML; }
function escAttr(t: string): string { return esc(t).replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }

function fmtUptime(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const p = (n: number): string => String(n).padStart(2, '0');
  return h > 0 ? `${h}h ${p(m)}m` : `${m}m ${p(s)}s`;
}

function copyLink(url: string): void {
  if (navigator.clipboard?.writeText) { void navigator.clipboard.writeText(url).catch(() => fallbackCopy(url)); return; }
  fallbackCopy(url);
}
function fallbackCopy(t: string): void {
  const ta = document.createElement('textarea');
  ta.value = t; ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
  document.body.appendChild(ta); ta.focus(); ta.select();
  try { document.execCommand('copy'); } catch { /* best-effort */ }
  ta.remove();
}

const replyDrafts = new Map<string, string>();
// Multi-select AskUserQuestion checkbox state, per requestId (#50) — purely
// client-side until Submit; pruned in render() when the card resolves.
const askKey = (pending: Pending) => `${pending.requestId}@${pending.ask?.version ?? 0}`;
const askPicks = new Map<string, Set<number>>();

/** markdown-ish approval body (fences + diff lines) with colors */
/** The card body is authored once, in the markdown the IM adapters speak
 *  (Telegram turns **bold** into <b>, Feishu renders it natively). The web
 *  reused that string as plain text, so an ask card printed its own
 *  `*header*` and `**1.**` markers on screen. Convert the same small subset
 *  here — bold, italic, inline code — and nothing else: this is a card body,
 *  not a document. Input is already HTML-escaped by the caller. */
function inline(escaped: string): string {
  return escaped.split(/(`[^`]+`)/g).map((part, i) => i % 2
    ? `<span class="k">${part.slice(1, -1)}</span>`
    : part
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')   // bold first, so it consumes paired **
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')).join('');
}

function renderApprovalBody(body: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const raw of body.split('\n')) {
    const m = raw.match(/^```(\w*)/);
    if (m) { fence = fence === null ? (m[1] || 'txt') : null; continue; }
    const line = esc(raw);
    if (fence === 'diff') {
      if (raw.startsWith('+')) { out.push(`<span class="d-add">${line}</span>`); continue; }
      if (raw.startsWith('-')) { out.push(`<span class="d-del">${line}</span>`); continue; }
      if (raw.startsWith('@@')) { out.push(`<span class="d-hunk">${line}</span>`); continue; }
    } else if (fence === 'bash') { out.push(`<span class="d-cmd">${line}</span>`); continue; }
    // 工具参数和文件正文必须逐字显示，不能把星号或反引号再次解释为排版。
    if (fence !== null) { out.push(line); continue; }
    if (raw.includes('⚠️')) { out.push(`<span class="d-del">${inline(line)}</span>`); continue; }
    out.push(inline(line));
  }
  return out.join('\n');
}

// ---- status palette (design c73ecba6) --------------------------------------
interface Palette { key: string; label: string; accent: string; fade: string; glow: string; glowbg: string; pillText: string; pillBg: string; pillBorder: string; run: boolean }
const RUNNING: Palette = { key: 'running', label: 'running', accent: '#35d07f', fade: 'rgba(53,208,127,.15)', glow: '#35d07f', glowbg: 'rgba(53,208,127,.10)', pillText: '#8ee6b4', pillBg: 'rgba(53,208,127,.10)', pillBorder: 'rgba(53,208,127,.30)', run: true };
const WAITING = (label: string): Palette => ({ key: 'waiting', label, accent: '#e6c169', fade: 'rgba(230,193,105,.12)', glow: 'rgba(230,193,105,.7)', glowbg: 'rgba(230,193,105,.08)', pillText: '#f0d492', pillBg: 'rgba(230,193,105,.10)', pillBorder: 'rgba(230,193,105,.32)', run: false });
const IDLE: Palette = { key: 'idle', label: 'idle', accent: '#5b9bff', fade: 'rgba(91,155,255,.12)', glow: 'rgba(91,155,255,.6)', glowbg: 'rgba(91,155,255,.07)', pillText: '#a9c7ff', pillBg: 'rgba(91,155,255,.10)', pillBorder: 'rgba(91,155,255,.30)', run: false };
function palette(s: SessionView): Palette {
  switch (s.status) {
    case 'active': return RUNNING;
    // The status decides the RANK — everything here is genuinely blocked — but
    // not the word. A question and an approval sit at the same rank and read
    // differently, so the card and its badge agree instead of contradicting
    // each other.
    case 'waiting-approval': return WAITING(s.pending?.localReview ? 'review locally' : s.pending?.answerKind === 'answer' ? 'answer' : 'approve');
    case 'waiting-input': return WAITING('reply');
    default: return IDLE;
  }
}

// ---- live terminal previews -------------------------------------------------
interface Preview { el: HTMLElement; term: Terminal; ws: WebSocket | null; dead: boolean; screen: HTMLElement; scaler: HTMLElement }
const previews = new Map<string, Preview>();

const COARSE = matchMedia('(pointer: coarse)').matches;
// Preview layout is chosen by the SESSION GRID, not the viewing device: a wide
// grid (PC-owned) is claude's blank-heavy layout (conversation top, prompt
// bottom, big gap) — show the whole screen; a narrow grid (phone-owned) packs
// content near the prompt — fill width and pin the bottom.
function fitPreview(pv: Preview): void {
  const t = pv.scaler.firstElementChild as HTMLElement;
  if (!t || t.offsetWidth === 0) return;

  if (pv.term.cols <= 70) {
    // narrow grid: fill width (never upscale), pin bottom, center if narrower
    const s = Math.min(pv.screen.clientWidth / t.offsetWidth, 1);
    const sh = Math.ceil(t.offsetHeight * s), sw = t.offsetWidth * s;
    const h = Math.min(COARSE ? 240 : 340, sh);
    pv.scaler.style.transform = `scale(${s})`;
    pv.screen.style.height = `${h}px`;
    pv.scaler.style.top = `${Math.min(0, h - sh)}px`;
    pv.scaler.style.left = `${Math.max(0, (pv.screen.clientWidth - sw) / 2)}px`;
    return;
  }
  // wide grid: show the WHOLE screen — contain (min of width-fit / height-fit), centered
  const maxH = COARSE ? 300 : 460;
  const s = Math.min(pv.screen.clientWidth / t.offsetWidth, maxH / t.offsetHeight);
  const w = t.offsetWidth * s;
  pv.scaler.style.transform = `scale(${s})`;
  pv.screen.style.height = `${Math.ceil(t.offsetHeight * s)}px`;
  pv.scaler.style.top = '0px';
  pv.scaler.style.left = `${Math.max(0, (pv.screen.clientWidth - w) / 2)}px`;
}

function createPreview(id: string, name: string): Preview {
  const el = document.createElement('div');
  el.className = 'win';
  el.innerHTML =
    '<div class="chrome">'
    + '<span class="tl" style="background:#ff5f57"></span><span class="tl" style="background:#febc2e"></span><span class="tl" style="background:#28c840"></span>'
    + `<span class="title">${esc(name)} — zsh</span></div>`
    + '<div class="screen"><div class="pv-scaler"></div></div>';
  const screen = el.querySelector('.screen') as HTMLElement;
  const scaler = el.querySelector('.pv-scaler') as HTMLElement;
  const term = new Terminal({ disableStdin: true, fontSize: 12, fontFamily: 'ui-monospace, Menlo, monospace', theme: { background: '#06080c' }, scrollback: 0 });
  term.open(scaler);
  const pv: Preview = { el, term, ws: null, dead: false, screen, scaler };
  el.addEventListener('click', () => window.open(`/s/${encodeURIComponent(id)}?token=${encodeURIComponent(token)}`, '_blank'));

  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  let r = 0;
  const connectPv = (): void => {
    if (pv.dead) return;
    const dec = new FrameDecoder();
    const sock = new WebSocket(`${proto}://${location.host}/ws/term/${encodeURIComponent(id)}?token=${encodeURIComponent(token)}`);
    sock.binaryType = 'arraybuffer';
    pv.ws = sock;
    sock.onopen = () => { r = 0; sock.send(encodeAttach(0, 0)); };
    sock.onmessage = (ev) => {
      for (const f of dec.push(new Uint8Array(ev.data as ArrayBuffer))) {
        if (f.type === FrameType.Data) term.write(f.payload);
        else if (f.type === FrameType.Size) { const { cols, rows } = parseDims(f.payload); term.resize(cols, rows); requestAnimationFrame(() => fitPreview(pv)); }
      }
    };
    sock.onclose = () => { if (!pv.dead) { r = Math.min(r + 1, 6); setTimeout(connectPv, 1000 * r); } };
    sock.onerror = () => sock.close();
  };
  connectPv();
  previews.set(id, pv);
  return pv;
}
function disposePreview(id: string): void {
  const pv = previews.get(id);
  if (!pv) return;
  pv.dead = true;
  try { pv.ws?.close(); } catch { /* ignore */ }
  pv.term.dispose(); pv.el.remove(); previews.delete(id);
}

const ICON_MUTE = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13.73 21a2 2 0 0 1-3.46 0"/><path d="M18.63 13A17.89 17.89 0 0 1 18 8"/><path d="M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14"/><path d="M18 8a6 6 0 0 0-9.33-5"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
const ICON_BELL = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>';
const ICON_LINK = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1"/><path d="M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1"/></svg>';
const ICON_CLIP = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>';

function iconBtn(cls: string, svg: string, title: string, on: () => void): HTMLButtonElement {
  const b = document.createElement('button');
  b.className = `icon-btn${cls ? ' ' + cls : ''}`;
  b.innerHTML = svg; b.title = title;
  b.onclick = (e) => { e.stopPropagation(); on(); };
  return b;
}

function card(s: SessionView): HTMLElement {
  const p = palette(s);
  const el = document.createElement('div');
  el.className = 'card';
  el.style.cssText = `--s-accent:${p.accent};--s-fade:${p.fade};--s-glow:${p.glow};--s-glowbg:${p.glowbg};--s-pilltext:${p.pillText};--s-pillbg:${p.pillBg};--s-pillborder:${p.pillBorder}`;
  el.innerHTML = '<div class="glow"></div><div class="rail"></div>';

  const body = document.createElement('div'); body.className = 'body';

  // head: name + pill / pid + path / uptime
  const head = document.createElement('div'); head.className = 'head';
  const uptime = s.startedAt ? `<div class="uptime" data-started="${s.startedAt}">uptime ${fmtUptime(Date.now() - s.startedAt)}</div>` : '';
  head.innerHTML =
    `<div class="row"><div class="name-wrap"><div class="name-line">`
    + `<span class="sdot${p.run ? ' run' : ''}"></span><span class="name" title="${escAttr(s.label)}">${esc(s.label)}</span></div></div>`
    + `<div class="right"><span class="pill">${p.label}</span>${uptime}</div></div>`
    + `<div class="meta">${s.pid != null ? `<span class="pid">PID ${Number(s.pid)}</span>` : ''}<span class="path" title="${escAttr(s.cwd)}">${esc(s.cwd)}</span></div>`;
  body.appendChild(head);

  // preview (wrapped) OR a message block
  if (s.kind === 'wrapped' && s.sockPath) {
    const pv = previews.get(s.id) ?? createPreview(s.id, s.label);
    body.appendChild(pv.el);
    requestAnimationFrame(() => fitPreview(pv));
  }

  // foot: approval / reply / last-msg + actions
  const foot = document.createElement('div'); foot.className = 'foot';
  foot.style.cssText = 'display:flex;flex-direction:column;gap:13px';

  if (s.pending) {
    const m = document.createElement('div'); m.className = 'msg approval';
    // pending.local = a CC-native dialog waiting at the terminal (notify mode /
    // full-mode defer) — nothing to answer from here, say so instead of
    // rendering dead Allow/Deny buttons (issue #49).
    // A `local` pending is a Claude Code dialog tlive does NOT hold: it cannot
    // see whether that dialog is still up, because the notification reporting
    // one carries no agent id, so one raised by a background agent is recorded
    // against the main session and answered by a tool call the clearing path
    // must ignore. So this says WHEN it was reported and how long ago, and stops
    // claiming the present tense once that age passes STALE_MS. A held pending
    // needs none of that: tlive owns the request and retires it itself.
    const age = Date.now() - s.pending.seenAt;
    const stale = !!s.pending.local && age > STALE_MS;
    const when = `${new Date(s.pending.seenAt).toLocaleTimeString()} · ${rel(age)}`;
    m.innerHTML = `<span class="k">${esc(s.pending.title)}</span>\n${renderApprovalBody(s.pending.body)}`
      + (s.pending.local
        ? `\n<span class="k">${stale ? 'reported waiting at the terminal' : 'waiting at the terminal — not answerable from here'} · ${esc(when)}</span>`
        : '');
    if (stale) m.style.opacity = '0.55';
    foot.appendChild(m);
  } else if (!(s.kind === 'wrapped' && s.sockPath) && (s.lastMessage || s.lastPrompt)) {
    const m = document.createElement('div'); m.className = 'msg';
    m.innerHTML = s.lastMessage ? `<span class="k">last:</span> ${esc(s.lastMessage)}` : `<span class="k">prompt:</span> ${esc(s.lastPrompt!)}`;
    foot.appendChild(m);
  }

  // subagent 计数(极简功能性徽章;视觉打磨留样式阶段)
  if (s.activeSubagents && s.activeSubagents > 0) {
    const sub = document.createElement('div'); sub.className = 'msg';
    sub.textContent = `🤖 ${s.activeSubagents} subagent${s.activeSubagents > 1 ? 's' : ''} running`;
    foot.appendChild(sub);
  }

  const actions = document.createElement('div'); actions.className = 'actions';

  if (s.pending?.ask) {
    // AskUserQuestion: option buttons instead of Allow/Deny — a generic deny
    // would feed the agent a bogus answer to its own question. Single select
    // fires on click; multiSelect keeps local checkbox state (askPicks) until
    // Submit. Skip leaves the whole batch to the terminal (pass-through).
    //
    // One call can carry several questions. The daemon owns the cursor and
    // ships one question at a time, so this only ever renders the current one
    // — answering here advances it, and answering the same batch from IM
    // repaints this card. The title already reads "Question 2/3"; Back undoes
    // a misclick on an earlier one.
    const rid = s.pending.requestId, ask = s.pending.ask;
    const key = askKey(s.pending);
    if (ask.multiSelect) {
      const picks = askPicks.get(key) ?? new Set<number>();
      ask.options.forEach((o, i) => {
        const b = document.createElement('button'); b.className = picks.has(i) ? 'btn ok' : 'btn';
        b.textContent = `${picks.has(i) ? '▣' : '▢'} ${o.label}`;
        if (o.description) b.title = o.description;
        b.onclick = () => {
          const p = askPicks.get(key) ?? new Set<number>();
          if (p.has(i)) p.delete(i); else p.add(i);
          askPicks.set(key, p);
          render();
        };
        actions.append(b);
      });
      const sub = document.createElement('button'); sub.className = 'btn ok'; sub.textContent = `Submit (${picks.size})`;
      sub.onclick = () => { if (picks.size) { send({ type: 'ask', requestId: rid, version: ask.version, picks: [...picks].sort((a, b) => a - b) }); askPicks.delete(key); } };
      actions.append(sub);
    } else {
      ask.options.forEach((o, i) => {
        const b = document.createElement('button'); b.className = 'btn ok'; b.textContent = `${i + 1}. ${o.label}`;
        if (o.description) b.title = o.description;
        b.onclick = () => send({ type: 'ask', requestId: rid, version: ask.version, picks: [i] });
        actions.append(b);
      });
    }
    if (ask.index > 0) {
      const back = document.createElement('button'); back.className = 'btn'; back.textContent = '← Back';
      back.title = 'Re-answer the previous question';
      back.onclick = () => { askPicks.delete(key); send({ type: 'ask', requestId: rid, version: ask.version, picks: [], back: true }); };
      actions.append(back);
    }
    const skip = document.createElement('button'); skip.className = 'btn no'; skip.textContent = 'Skip';
    skip.title = ask.total > 1
      ? 'Leave all these questions to the terminal'
      : 'Leave the question to the terminal';
    skip.onclick = () => send({ type: 'ask', requestId: rid, version: ask.version, picks: [], skip: true });
    actions.append(skip);
  } else if (s.pending && !s.pending.local) {
    const rid = s.pending.requestId, tool = s.pending.toolName;
    const ok = document.createElement('button'); ok.className = 'btn ok'; ok.textContent = '✅ Allow';
    ok.onclick = () => send({ type: 'approve', requestId: rid, approved: true });
    const no = document.createElement('button'); no.className = 'btn no'; no.textContent = '❌ Deny';
    no.onclick = () => send({ type: 'approve', requestId: rid, approved: false });
    if (!s.pending.localReview) actions.append(ok);
    actions.append(no);
    if (tool && !s.pending.localReview) {
      const al = document.createElement('button'); al.className = 'btn ok'; al.textContent = `Allow ${tool} in tlive this session`;
      al.title = 'Allow in tlive until /trust off or restart. Native checks still apply.';
      al.onclick = () => send({ type: 'approve', requestId: rid, approved: true, alwaysAllowTool: tool });
      actions.append(al);
    }
    if (s.pending.syncOnly || s.pending.localReview) {
      const back = document.createElement('button'); back.className = 'btn'; back.textContent = 'Answer locally';
      back.onclick = () => send({ type: 'handback', requestId: rid });
      actions.append(back);
    }
  }

  actions.appendChild(iconBtn(s.muted ? 'on' : '', s.muted ? ICON_MUTE : ICON_BELL,
    s.muted ? 'Muted — resume IM cards/notifications' : 'Mute IM cards/notifications for this session',
    () => send({ type: 'mute', id: s.id, muted: !s.muted })));

  if (s.sockPath) {
    actions.appendChild(iconBtn('', ICON_LINK, 'Copy session link',
      () => copyLink(`${location.origin}/s/${encodeURIComponent(s.id)}?token=${encodeURIComponent(token)}`)));
    actions.appendChild(iconBtn('', ICON_CLIP, 'Send a file/photo to this session', () => {
      const input = document.createElement('input'); input.type = 'file'; input.multiple = true;
      input.onchange = async () => {
        const paths: string[] = [];
        for (const f of Array.from(input.files ?? [])) {
          try { const res = await fetch(`/api/upload?name=${encodeURIComponent(f.name)}&token=${encodeURIComponent(token)}`, { method: 'POST', body: f }); if (res.ok) paths.push(((await res.json()) as { path: string }).path); } catch { /* skip */ }
        }
        if (paths.length) send({ type: 'inject', id: s.id, text: paths.join(' ') });
      };
      input.click();
    }));
  }

  const spring = document.createElement('div'); spring.className = 'spring'; actions.appendChild(spring);

  if (s.sockPath) {
    const link = document.createElement('a'); link.className = 'term-btn';
    link.href = `/s/${encodeURIComponent(s.id)}?token=${encodeURIComponent(token)}`;
    link.target = '_blank'; link.rel = 'noopener';
    link.innerHTML = '<span class="g">&gt;_</span><span>Terminal</span>';
    actions.appendChild(link);
  }
  foot.appendChild(actions);

  if (s.status === 'waiting-input' && s.continueId) {
    const cid = s.continueId;
    const row = document.createElement('div'); row.className = 'reply';
    const input = document.createElement('input');
    input.className = 'reply-input'; input.dataset.sid = s.id; input.placeholder = 'reply to continue…';
    input.value = replyDrafts.get(s.id) ?? '';
    input.oninput = () => { replyDrafts.set(s.id, input.value); };
    const btn = document.createElement('button'); btn.className = 'btn ok'; btn.textContent = 'Send';
    const fire = (): void => { const t = input.value.trim(); if (t) { send({ type: 'reply', requestId: cid, text: t }); replyDrafts.delete(s.id); input.value = ''; } };
    btn.onclick = fire; input.onkeydown = (e) => { if (e.key === 'Enter') fire(); };
    row.append(input, btn); foot.appendChild(row);
  }

  body.appendChild(foot);
  el.appendChild(body);
  return el;
}

// needs-attention first, then most-recent
const RANK: Record<Status, number> = { 'waiting-approval': 0, 'waiting-input': 1, 'active': 2, 'idle': 3 };

function render(): void {
  const list = [...sessions.values()].sort((a, b) => RANK[a.status] - RANK[b.status] || b.lastActivityAt - a.lastActivityAt);
  // prune checkbox state for ask cards that are no longer pending
  const liveAskRids = new Set(list.filter((s) => s.pending?.ask).map((s) => askKey(s.pending!)));
  for (const rid of [...askPicks.keys()]) if (!liveAskRids.has(rid)) askPicks.delete(rid);
  empty.style.display = list.length ? 'none' : 'block';
  count.textContent = String(list.length);
  const active = document.activeElement as HTMLInputElement | null;
  const focusSid = active?.classList.contains('reply-input') ? active.dataset.sid : undefined;
  const caret = active?.selectionStart ?? null;
  grid.replaceChildren(...list.map(card));
  if (focusSid) {
    const next = grid.querySelector(`.reply-input[data-sid="${CSS.escape(focusSid)}"]`) as HTMLInputElement | null;
    if (next) { next.focus(); if (caret != null) try { next.setSelectionRange(caret, caret); } catch { /* ignore */ } }
  }
  for (const id of [...previews.keys()]) {
    const s = sessions.get(id);
    if (!s || s.kind !== 'wrapped' || !s.sockPath) disposePreview(id);
  }
}

window.addEventListener('resize', () => { for (const pv of previews.values()) fitPreview(pv); });
// uptime ticks every second without rebuilding cards (keeps focus + previews)
setInterval(() => {
  document.querySelectorAll<HTMLElement>('.uptime[data-started]').forEach((el) => {
    const t = Number(el.dataset.started); if (t) el.textContent = `uptime ${fmtUptime(Date.now() - t)}`;
  });
}, 1000);

reconcile();
connect();
