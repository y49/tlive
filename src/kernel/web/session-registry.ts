//
// In-memory rich registry of AI-coding sessions.
// Keying: wrapped sessions (`tlive run`) key by their run uuid — several may
// share one cwd. Hook-only sessions key by the vendor's own session id (CC
// session_id / Codex codex:<threadId>) — falling back to cwd only when no
// session id is available at all (see resolveKey in bootstrap.ts). Keying by
// cwd would let two sessions in the same directory share one registry entry,
// clobbering each other's state — that bug is exactly why key and cwd are
// two separate fields here: cwd is carried on its own (immutable after the
// session's first write — see upsert()) purely for display (label =
// basename(cwd)), never for identity.
// Hook traffic from INSIDE a wrapped pty carries TLIVE_SESSION and is routed
// to that exact card by the daemon. Vendor-neutral; stores only current state
// per session — never history/timelines. Staleness ("stuck Nm") is computed
// by the frontend from lastActivityAt; this layer only stores the timestamp.

import { basename } from 'node:path';
import type { SessionMeta } from '../ipc/protocol.js';

export type SessionStatus = 'active' | 'waiting-approval' | 'waiting-input' | 'idle';
export type SessionKind = 'wrapped' | 'hook';

export interface PendingApproval {
  requestId: string;
  syncOnly?: boolean;
  localReview?: boolean;
  /** Which word a surface should use for this one: a yes-or-no decision, or a
   *  question waiting for an answer. Both share the `waiting-approval` status,
   *  because both are genuinely blocked and belong at the same rank — but the
   *  status is also where the dashboard picks its badge text, so an elicitation
   *  dialog came out titled "Needs your answer" next to a badge reading
   *  "approve". One card, two claims, disagreeing. Absent means approve, which
   *  is what every held request is. */
  answerKind?: 'approve' | 'answer';
  /** When this claim was made, ms epoch. Required on purpose: a card that says
   *  "waiting at the terminal" is asserting a present state tlive cannot verify
   *  — the notification reporting a dialog carries no agent id, so one raised by
   *  a background agent is recorded here against the main session and answered
   *  by a tool call the clearing path must ignore. Timestamping the claim is
   *  what lets the dashboard show its age instead of insisting it is still true,
   *  and making the field required means a new construction site cannot forget
   *  to date its own claim. */
  seenAt: number;
  title: string;
  body: string;
  toolName?: string; // for "always allow <tool>" actions
  /** True = a CC-native dialog waiting at the terminal (notify mode / full-mode
   *  defer) — the dashboard renders it read-only ("answer in the terminal"),
   *  no Allow/Deny buttons: there is no held request to answer (issue #49). */
  local?: boolean;
  /** AskUserQuestion payload (#50): the dashboard renders option buttons
   *  (single-pick, or checkboxes + Submit when multiSelect) instead of
   *  Allow/Deny — a generic deny would feed the agent a bogus answer to its
   *  own question. Shape mirrors ask-renderer's AskCard, structurally typed
   *  here to keep the web layer decoupled from the permission layer. */
  ask?: {
    question: string; header?: string;
    options: Array<{ label: string; description?: string }>;
    multiSelect: boolean;
    /** Position in the batch (0-based) and its size. One AskUserQuestion call
     *  can carry several questions; the daemon owns the cursor and ships one
     *  question at a time, so the card renders a "2/3" badge and a Back
     *  button rather than pretending the batch is a single question. */
    index: number; total: number; version?: number;
  };
}

export interface SessionView {
  id: string; // wrapped: run uuid; hook-only: vendor session id (falls back to cwd only if absent — see resolveKey in bootstrap.ts)
  label: string;
  cwd: string;
  kind: SessionKind;
  status: SessionStatus;
  lastActivityAt: number;
  lastMessage?: string;
  lastPrompt?: string;
  /** Count of currently-running subagents (SubagentStart/Stop) — "is it actually working". */
  activeSubagents?: number;
  pending?: PendingApproval;
  /** Live Stop-hook continue requestId while status is waiting-input (reply target). */
  continueId?: string;
  muted: boolean;
  sockPath?: string; // wrapped sessions only
  pid?: number; // wrapped sessions only (`tlive run` process — liveness sweep)
  startedAt?: number; // wrapped sessions only — ms epoch, for uptime
}

export interface UpsertPatch {
  /** Registry key. Defaults to cwd (hook-only sessions). */
  key?: string;
  cwd: string;
  label?: string;
  kind?: SessionKind;
  status?: SessionStatus;
  lastActivityAt?: number;
  lastMessage?: string;
  lastPrompt?: string;
  /** Absolute count (applyMonitorEvent computes prev+delta). undefined → leave unchanged. */
  activeSubagents?: number;
  /** object → set; null → clear; undefined → leave unchanged. */
  pending?: PendingApproval | null;
  /** string → set; null → clear; undefined → leave unchanged. */
  continueId?: string | null;
  sockPath?: string;
  pid?: number;
  startedAt?: number;
}

export class SessionRegistry {
  private byKey = new Map<string, SessionView>();

  /** Merge a patch into the session under `key ?? cwd`; create it if absent. */
  upsert(patch: UpsertPatch): SessionView {
    const key = patch.key ?? patch.cwd;
    const prev = this.byKey.get(key);
    const cwd = prev?.cwd ?? patch.cwd; // the display cwd never mutates after creation
    const next: SessionView = {
      id: key,
      cwd,
      label: patch.label ?? prev?.label ?? (basename(cwd) || cwd),
      kind: prev?.kind === 'wrapped' ? 'wrapped' : (patch.kind ?? prev?.kind ?? 'hook'),
      status: patch.status ?? prev?.status ?? 'idle',
      lastActivityAt: patch.lastActivityAt ?? Date.now(),
      muted: prev?.muted ?? false,
    };
    const lastMessage = patch.lastMessage ?? prev?.lastMessage;
    if (lastMessage !== undefined) next.lastMessage = lastMessage;
    const lastPrompt = patch.lastPrompt ?? prev?.lastPrompt;
    if (lastPrompt !== undefined) next.lastPrompt = lastPrompt;
    const activeSubagents = patch.activeSubagents ?? prev?.activeSubagents;
    if (activeSubagents !== undefined) next.activeSubagents = activeSubagents;
    const sockPath = patch.sockPath ?? prev?.sockPath;
    if (sockPath !== undefined) next.sockPath = sockPath;
    const pid = patch.pid ?? prev?.pid;
    if (pid !== undefined) next.pid = pid;
    const startedAt = patch.startedAt ?? prev?.startedAt;
    if (startedAt !== undefined) next.startedAt = startedAt;
    if (patch.pending === null) {
      // cleared: leave next.pending undefined
    } else if (patch.pending !== undefined) {
      next.pending = patch.pending;
    } else if (prev?.pending !== undefined) {
      next.pending = prev.pending;
    }
    if (patch.continueId === null) {
      // cleared: leave next.continueId undefined
    } else if (patch.continueId !== undefined) {
      next.continueId = patch.continueId;
    } else if (prev?.continueId !== undefined) {
      next.continueId = prev.continueId;
    }
    this.byKey.set(key, next);
    return next;
  }

  /** Toggle per-session mute; returns the updated view, or undefined if absent. */
  setMuted(id: string, muted: boolean): SessionView | undefined {
    const prev = this.byKey.get(id);
    if (!prev) return undefined;
    const next = { ...prev, muted };
    this.byKey.set(id, next);
    return next;
  }

  /** Remove by id. Returns the removed view for broadcast, or undefined. */
  remove(id: string): SessionView | undefined {
    const v = this.byKey.get(id);
    if (!v) return undefined;
    this.byKey.delete(id);
    return v;
  }

  /** Wrapped session (`tlive run`): keyed by its run uuid — several wrapped
   *  sessions may share one cwd. */
  register(meta: SessionMeta): SessionView {
    return this.upsert({ key: meta.id, cwd: meta.cwd, label: meta.label, kind: 'wrapped', sockPath: meta.sockPath, pid: meta.pid, ...(meta.startedAt !== undefined ? { startedAt: meta.startedAt } : {}), status: 'active' });
  }

  /** `tlive run` exit: remove the wrapped session by its (uuid) meta id. */
  unregister(metaId: string): SessionView | undefined {
    return this.remove(metaId);
  }

  get(id: string): SessionView | undefined {
    return this.byKey.get(id);
  }
  list(): SessionView[] {
    return [...this.byKey.values()];
  }
}
