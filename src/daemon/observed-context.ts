// ---------------------------------------------------------------------------
// SessionStart context of observed sessions: the team notes cached per
// working directory, and the reply to a SessionStart hook (at once when the
// notes are known, else after the relay delivers them or a short wait).
// ---------------------------------------------------------------------------

import { isPrivateTeamMemoryItem, type TeamMemoryItem } from "../contracts/supervisor.js";
import type { HookConnection } from "./socket-server.js";
import { buildSessionContext } from "./session-context.js";
import {
  MAX_CACHED_NOTE_DIRS,
  patchSession,
  SESSION_START_NOTES_WAIT_MS,
  type ObservedSession,
  type Timer,
} from "./observed-session-model.js";
import { mapWithNewest } from "./observed-values.js";

interface CachedNotes {
  notes: TeamMemoryItem[];
  repoFullName: string | null;
  /** The relay's prompt of `notes`; null when it sent none or when private notes were left out of the cache. */
  prompt: string | null;
}

/** Notes last delivered per working directory, so the next session there starts at once. */
export class TeamNotesCache {
  private byCwd: ReadonlyMap<string, CachedNotes> = new Map();

  /**
   * Remember the notes of a directory for the next session there. Private team
   * notes are never kept: they were delivered for that session's audience, and
   * the next session gets them only from its own delivery. The relay's prompt
   * renders them too, so it is only kept for a set without private notes.
   */
  remember(cwd: string, notes: TeamMemoryItem[], repoFullName: string | null, prompt: string | null = null): void {
    const shared = notes.filter((n) => !isPrivateTeamMemoryItem(n));
    const kept = { notes: shared, repoFullName, prompt: shared.length === notes.length ? prompt : null };
    this.byCwd = mapWithNewest(this.byCwd, cwd, kept, MAX_CACHED_NOTE_DIRS);
  }

  has(cwd: string): boolean {
    return this.byCwd.has(cwd);
  }

  get(cwd: string): CachedNotes | undefined {
    return this.byCwd.get(cwd);
  }

  /** The relay connection may belong to another login now: forget everything. */
  clear(): void {
    this.byCwd = new Map();
  }
}

export interface SessionStartOptions {
  cache: TeamNotesCache;
  timer: Timer;
  relayReady: () => boolean;
  toolsAvailable: boolean;
}

function replyContext(session: ObservedSession, conn: HookConnection, opts: SessionStartOptions): void {
  if (conn.closed) return;
  const cached = opts.cache.get(session.cwd);
  const notes = session.notes ?? cached?.notes ?? null;
  const notesPrompt = session.notes ? session.notesPrompt : (cached?.prompt ?? null);
  const repoFullName = session.repo?.repoFullName ?? cached?.repoFullName ?? null;
  conn.reply({
    v: 1,
    type: "context",
    additionalContext: buildSessionContext({ notes, notesPrompt, repoFullName, toolsAvailable: opts.toolsAvailable }),
  });
}

/** Answer a SessionStart hook with the session's context. */
export function answerSessionStart(session: ObservedSession, conn: HookConnection, opts: SessionStartOptions): void {
  if (session.notes || opts.cache.has(session.cwd) || !opts.relayReady()) {
    replyContext(session, conn, opts);
    return;
  }
  // First session in this directory: give the relay a moment to deliver the team notes.
  const timer = opts.timer(() => {
    // Remember that nothing came, so the next session here does not wait again.
    if (!opts.cache.has(session.cwd)) opts.cache.remember(session.cwd, [], null);
    replyContext(session, conn, opts);
  }, SESSION_START_NOTES_WAIT_MS);
  const onNotes = () => {
    timer.cancel();
    replyContext(session, conn, opts);
  };
  patchSession(session, { contextWaiters: [...session.contextWaiters, onNotes] });
  conn.onClose(() => timer.cancel());
}

/** Run (once) every SessionStart hook waiting for the notes. */
export function releaseContextWaiters(session: ObservedSession): void {
  const waiters = session.contextWaiters;
  patchSession(session, { contextWaiters: [] });
  waiters.forEach((w) => w());
}
