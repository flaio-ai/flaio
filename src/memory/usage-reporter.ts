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

interface SessionUsage {
  pending: SessionContextUse[];
  /** `how\0id` of every use queued for this session (sent or not). */
  queued: Set<string>;
}

const keyOf = (use: Pick<SessionContextUse, "id" | "how">) => `${use.how}\u0000${use.id}`;

function defaultSetTimer(fn: () => void, ms: number): unknown {
  const handle = setTimeout(fn, ms);
  // A pending report never keeps the process alive.
  if (typeof handle === "object" && handle !== null && "unref" in handle) handle.unref();
  return handle;
}

export class MemoryUsageReporter {
  private readonly sessions = new Map<string, SessionUsage>();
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
    let usage = this.sessions.get(sessionId);
    if (!usage) {
      usage = { pending: [], queued: new Set() };
      this.sessions.set(sessionId, usage);
    }
    const at = this.now();
    const trimmedWhy = why?.trim().slice(0, SESSION_CONTEXT_LIMITS.why);
    const added: string[] = [];
    for (const id of ids) {
      if (typeof id !== "string" || id.length === 0 || id.length > 128) continue;
      const use: SessionContextUse = { id, how, at, ...(how === "cited" && trimmedWhy ? { why: trimmedWhy } : {}) };
      const key = keyOf(use);
      if (usage.queued.has(key)) continue;
      // The relay keeps at most this many uses per session: more is never useful.
      if (usage.queued.size >= SESSION_CONTEXT_LIMITS.used) break;
      usage.queued.add(key);
      usage.pending.push(use);
      added.push(id);
    }
    if (added.length > 0) this.schedule();
    return added;
  }

  /** Uses queued and not yet sent (tests, diagnostics). */
  pendingCount(sessionId?: string): number {
    if (sessionId !== undefined) return this.sessions.get(sessionId)?.pending.length ?? 0;
    let n = 0;
    for (const usage of this.sessions.values()) n += usage.pending.length;
    return n;
  }

  /** Send every queued use now. What cannot be sent stays queued. */
  flush(): void {
    this.cancelTimer();
    for (const sessionId of [...this.sessions.keys()]) this.flushSession(sessionId);
  }

  /** Send the queued uses of one session now. Returns false when some could not be sent. */
  flushSession(sessionId: string): boolean {
    const usage = this.sessions.get(sessionId);
    if (!usage) return true;
    while (usage.pending.length > 0) {
      const batch = usage.pending.slice(0, SESSION_CONTEXT_LIMITS.idsPerMessage);
      let sent = false;
      try {
        sent = this.deps.send({ type: "cli_memory_usage", sessionId, uses: batch });
      } catch (err) {
        debugLog(`memory usage report for ${sessionId} failed: ${String(err)}`);
      }
      if (!sent) return false;
      usage.pending.splice(0, batch.length);
    }
    return true;
  }

  /** The session ended: send what it has (if the relay is there) and forget it. */
  sessionClosed(sessionId: string): void {
    if (!this.flushSession(sessionId)) {
      debugLog(`memory usage of closed session ${sessionId} dropped: relay not connected`);
    }
    this.sessions.delete(sessionId);
  }

  /** Forget everything (logout, memory switched off). */
  clear(): void {
    this.cancelTimer();
    this.sessions.clear();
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
