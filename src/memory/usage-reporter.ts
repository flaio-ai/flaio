// ---------------------------------------------------------------------------
// Team memory usage reports (cli_memory_usage).
//
// Which notes a session used: the ones the agent cited (cite_team_memory) and
// the ones search_team_memory returned, whether the answer came from the set
// the relay delivered (no relay round trip) or from the relay. Uses are
// queued per session and sent in batches, so a burst of searches costs one
// message. A use is queued once per (session, note, how): the relay merges
// idempotently anyway, this only saves traffic. While the relay is not
// connected the queue waits (bounded) and goes out on the next flush.
// ---------------------------------------------------------------------------

import { SESSION_CONTEXT_LIMITS, type SessionContextUse } from "../contracts/supervisor.js";
import type { CliMemoryUsageMsg } from "../relay/relay-protocol.js";
import { makeDebugLog } from "../connectors/debug.js";

const debugLog = makeDebugLog("memory");

/** How long uses wait for more before they are sent. */
export const USAGE_FLUSH_DELAY_MS = 3_000;

/** Sends one message; false when it could not be sent (relay not connected). Must not throw. */
export type UsageSender = (msg: CliMemoryUsageMsg) => boolean;

export interface UsageReporterDeps {
  send: UsageSender;
  now?: () => number;
  flushDelayMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface SessionUsage {
  pending: readonly SessionContextUse[];
  /** `how\0id` of every use queued for this session (sent or not). */
  queued: ReadonlySet<string>;
}

const EMPTY_USAGE: SessionUsage = { pending: [], queued: new Set() };

const keyOf = (use: Pick<SessionContextUse, "id" | "how">) => `${use.how}\u0000${use.id}`;

const isValidNoteId = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= 128;

/**
 * Add `uses` to a session's queue: each (note, how) once, ever, and never more
 * than the relay keeps per session. Returns the new queue and the uses added.
 */
export function queueUses(
  usage: SessionUsage,
  uses: readonly SessionContextUse[],
): { usage: SessionUsage; added: SessionContextUse[] } {
  const unseen = uses.filter((use, index) => {
    const key = keyOf(use);
    return !usage.queued.has(key) && uses.findIndex((other) => keyOf(other) === key) === index;
  });
  // The relay keeps at most this many uses per session: more is never useful.
  const added = unseen.slice(0, Math.max(0, SESSION_CONTEXT_LIMITS.used - usage.queued.size));
  return {
    usage: { pending: [...usage.pending, ...added], queued: new Set([...usage.queued, ...added.map(keyOf)]) },
    added,
  };
}

function defaultSetTimer(fn: () => void, ms: number): unknown {
  const handle = setTimeout(fn, ms);
  // A pending report never keeps the process alive.
  if (typeof handle === "object" && handle !== null && "unref" in handle) handle.unref();
  return handle;
}

export class MemoryUsageReporter {
  /** Replaced on every change, never changed in place. */
  private sessions: ReadonlyMap<string, SessionUsage> = new Map();
  private readonly now: () => number;
  private readonly delay: number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private timer: unknown = null;

  constructor(private readonly deps: UsageReporterDeps) {
    this.now = deps.now ?? Date.now;
    this.delay = deps.flushDelayMs ?? USAGE_FLUSH_DELAY_MS;
    this.setTimer = deps.setTimer ?? defaultSetTimer;
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  /**
   * Queue uses of `ids` by `sessionId`. Returns the ids queued now (the ones
   * not queued before for that kind). `why` only applies to citations.
   */
  record(sessionId: string, ids: readonly string[], how: SessionContextUse["how"], why?: string): string[] {
    const at = this.now();
    const trimmedWhy = why?.trim().slice(0, SESSION_CONTEXT_LIMITS.why);
    const uses = ids
      .filter(isValidNoteId)
      .map((id): SessionContextUse => ({ id, how, at, ...(how === "cited" && trimmedWhy ? { why: trimmedWhy } : {}) }));
    const queued = queueUses(this.sessions.get(sessionId) ?? EMPTY_USAGE, uses);
    this.setUsage(sessionId, queued.usage);
    if (queued.added.length > 0) this.schedule();
    return queued.added.map((use) => use.id);
  }

  /** Uses queued and not yet sent (tests, diagnostics). */
  pendingCount(sessionId?: string): number {
    if (sessionId !== undefined) return this.sessions.get(sessionId)?.pending.length ?? 0;
    return [...this.sessions.values()].reduce((n, usage) => n + usage.pending.length, 0);
  }

  /** Send every queued use now. What cannot be sent stays queued. */
  flush(): void {
    this.cancelTimer();
    [...this.sessions.keys()].forEach((sessionId) => this.flushSession(sessionId));
  }

  /** Send the queued uses of one session now. Returns false when some could not be sent. */
  flushSession(sessionId: string): boolean {
    const usage = this.sessions.get(sessionId);
    if (!usage || usage.pending.length === 0) return true;
    const batch = usage.pending.slice(0, SESSION_CONTEXT_LIMITS.idsPerMessage);
    if (!this.sendBatch(sessionId, batch)) return false;
    const current = this.sessions.get(sessionId);
    if (!current) return true;
    this.setUsage(sessionId, { ...current, pending: current.pending.slice(batch.length) });
    return this.flushSession(sessionId);
  }

  /** One cli_memory_usage message; false when it was not sent. A throwing sender counts as not sent. */
  private sendBatch(sessionId: string, batch: readonly SessionContextUse[]): boolean {
    try {
      return this.deps.send({ type: "cli_memory_usage", sessionId, uses: [...batch] });
    } catch (err) {
      debugLog(`memory usage report for ${sessionId} failed: ${String(err)}`);
      return false;
    }
  }

  private setUsage(sessionId: string, usage: SessionUsage): void {
    this.sessions = new Map([...this.sessions, [sessionId, usage]]);
  }

  /** The session ended: send what it has (if the relay is there) and forget it. */
  sessionClosed(sessionId: string): void {
    if (!this.flushSession(sessionId)) {
      debugLog(`memory usage of closed session ${sessionId} dropped: relay not connected`);
    }
    this.sessions = new Map([...this.sessions].filter(([id]) => id !== sessionId));
  }

  /** Forget everything (logout, memory switched off). */
  clear(): void {
    this.cancelTimer();
    this.sessions = new Map();
  }

  /** Stop the flush timer without sending (shutdown, tests). */
  dispose(): void {
    this.cancelTimer();
  }

  private schedule(): void {
    if (this.timer !== null) return;
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.flush();
    }, this.delay);
  }

  private cancelTimer(): void {
    if (this.timer === null) return;
    this.clearTimer(this.timer);
    this.timer = null;
  }
}
