// ---------------------------------------------------------------------------
// Orchestrator event inbox.
//
// Sources push OrchestratorEvents (./events.ts, ./sources.ts). The inbox
//   1. drops kinds that are not in `orchestrator.wakeOn` (tickets assigned
//      from the board always pass) and events about the orchestrator's own
//      session,
//   2. keeps one queued event per key (a newer one replaces the older one),
//   3. waits for a quiet moment (debounce, with an upper bound),
//   4. and, only while the orchestrator session is idle (waiting for input),
//      types ONE prompt containing the whole batch into it.
// A delivered batch is one "wake"; `orchestrator.dailyWakeLimit` caps wakes
// per local day (the count survives a restart of Flaio).
//
// The inbox knows nothing about where events come from, so schedule ticks
// (slice 2b) and platform events (slice 2c) are new callers of push().
// ---------------------------------------------------------------------------

import fs from "node:fs";
import path from "node:path";
import { isBoardTicketEventKind } from "../contracts/board-ticket.js";
import type { ActivityLog } from "./activity-log.js";
import { orchestratorDir } from "./activity-log.js";
import { renderEventBatch, type OrchestratorEvent } from "./events.js";

/** Where a batch is delivered: the orchestrator session. */
export interface InboxTarget {
  /** Flaio session id of the orchestrator session; null while it is not running. */
  sessionId(): string | null;
  /** True only when the session is waiting for input (not working, not waiting for a permission). */
  isIdle(): boolean;
  /** Type the prompt and press Enter. Resolves to false when it could not be submitted. */
  deliver(prompt: string): Promise<boolean>;
}

export interface InboxOptions {
  target: InboxTarget;
  /** Event kinds that may wake the orchestrator (read on every push, so a settings change applies at once). */
  getWakeOn: () => readonly string[];
  /** Most wakes per local day (read on every delivery). */
  getDailyLimit: () => number;
  log?: ActivityLog;
  /** Quiet time after the latest event before a batch is delivered. */
  debounceMs?: number;
  /** A batch is not held back by new events for longer than this. */
  maxWaitMs?: number;
  /** How often delivery is retried while the orchestrator is busy. */
  retryMs?: number;
  /** The same key is not delivered twice within this time; the newer event waits. */
  cooldownMs?: number;
  /** Shortest time between two deliveries. */
  minGapMs?: number;
  maxBatch?: number;
  maxQueue?: number;
  /** File holding the day's wake count; null = memory only. Default: ~/.config/flaio/orchestrator/wake-state.json. */
  statePath?: string | null;
  now?: () => number;
}

/** "refused": an event about an assigned ticket that would have to wait for tomorrow, because today's wakes are used up. */
export type PushResult = "queued" | "filtered" | "self" | "refused";

interface WakeState {
  day: string;
  wakes: number;
}

export function defaultWakeStatePath(): string {
  return path.join(orchestratorDir(), "wake-state.json");
}

function localDay(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export class OrchestratorInbox {
  private readonly target: InboxTarget;
  private readonly getWakeOn: () => readonly string[];
  private readonly getDailyLimit: () => number;
  private readonly log?: ActivityLog;
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly retryMs: number;
  private readonly cooldownMs: number;
  private readonly minGapMs: number;
  private readonly maxBatch: number;
  private readonly maxQueue: number;
  private readonly statePath: string | null;
  private readonly now: () => number;

  /** key -> event, in the order the latest event of each key arrived. */
  private queue = new Map<string, OrchestratorEvent>();
  private lastDeliveredAt = new Map<string, number>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private firstQueuedAt: number | null = null;
  private lastDeliveryAt = 0;
  private delivering = false;
  private stopped = false;
  private wakeState: WakeState;
  private limitLoggedDay: string | null = null;

  constructor(options: InboxOptions) {
    this.target = options.target;
    this.getWakeOn = options.getWakeOn;
    this.getDailyLimit = options.getDailyLimit;
    this.log = options.log;
    this.debounceMs = options.debounceMs ?? 3000;
    this.maxWaitMs = options.maxWaitMs ?? 15_000;
    this.retryMs = options.retryMs ?? 2000;
    this.cooldownMs = options.cooldownMs ?? 30_000;
    this.minGapMs = options.minGapMs ?? 5000;
    this.maxBatch = options.maxBatch ?? 20;
    this.maxQueue = options.maxQueue ?? 200;
    this.statePath = options.statePath === undefined ? defaultWakeStatePath() : options.statePath;
    this.now = options.now ?? Date.now;
    this.wakeState = this.loadWakeState();
  }

  /** Offer an event. Returns what happened to it. */
  push(event: OrchestratorEvent): PushResult {
    if (this.stopped) return "filtered";
    const isBoardTicket = isBoardTicketEventKind(event.kind);
    if (!isBoardTicket && !this.getWakeOn().includes(event.kind)) return "filtered";
    if (this.isOwn(event)) return "self";
    if (isBoardTicket && this.wakesToday() >= this.getDailyLimit()) return "refused";

    // Re-insert so the queue stays ordered by each key's latest event.
    this.queue.delete(event.key);
    this.queue.set(event.key, event);
    while (this.queue.size > this.maxQueue) {
      const oldest = this.queue.keys().next().value;
      if (oldest === undefined) break;
      this.queue.delete(oldest);
    }

    const now = this.now();
    if (this.firstQueuedAt === null) this.firstQueuedAt = now;
    const latest = this.firstQueuedAt + this.maxWaitMs - now;
    this.schedule(Math.max(0, Math.min(this.debounceMs, latest)));
    return "queued";
  }

  /** Try a delivery now (e.g. the orchestrator just became idle). */
  poke(): void {
    if (this.queue.size > 0 && !this.stopped) this.schedule(0);
  }

  /** Events waiting for delivery, oldest first. */
  pending(): OrchestratorEvent[] {
    return [...this.queue.values()];
  }

  /** Wakes delivered today. */
  wakesToday(): number {
    this.rollDay();
    return this.wakeState.wakes;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.queue.clear();
  }

  private isOwn(event: OrchestratorEvent): boolean {
    const own = this.target.sessionId();
    return !!own && !!event.sessionId && event.sessionId === own;
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, delayMs);
    this.timer.unref?.();
  }

  private async flush(): Promise<void> {
    if (this.stopped || this.delivering || this.queue.size === 0) return;
    const now = this.now();

    // Only an idle orchestrator is interrupted; otherwise keep the batch and look again shortly.
    if (!this.target.sessionId() || !this.target.isIdle() || now - this.lastDeliveryAt < this.minGapMs) {
      this.schedule(this.retryMs);
      return;
    }

    const batch: OrchestratorEvent[] = [];
    let nextCooldownEnd: number | null = null;
    for (const [key, event] of this.queue) {
      if (this.isOwn(event) || event.isStale?.()) {
        this.queue.delete(key);
        continue;
      }
      const last = this.lastDeliveredAt.get(key);
      if (last !== undefined && now - last < this.cooldownMs) {
        const end = last + this.cooldownMs;
        nextCooldownEnd = nextCooldownEnd === null ? end : Math.min(nextCooldownEnd, end);
        continue;
      }
      if (batch.length < this.maxBatch) batch.push(event);
    }
    if (this.queue.size === 0) this.firstQueuedAt = null;
    if (batch.length === 0) {
      if (nextCooldownEnd !== null) this.schedule(Math.max(this.retryMs, nextCooldownEnd - now));
      return;
    }

    this.rollDay();
    const limit = this.getDailyLimit();
    if (this.wakeState.wakes >= limit) {
      if (this.limitLoggedDay !== this.wakeState.day) {
        this.limitLoggedDay = this.wakeState.day;
        this.log?.record({
          type: "inbox",
          action: "wake",
          outcome: "refused",
          detail: `daily wake limit reached (${limit}); ${this.queue.size} event(s) held until tomorrow`,
        });
      }
      // Look again later: the day may have rolled over, or the limit may have been raised.
      this.schedule(Math.max(this.retryMs, 15 * 60 * 1000));
      return;
    }

    for (const event of batch) this.queue.delete(event.key);
    const remaining = this.queue.size;
    this.wakeState.wakes += 1;
    this.saveWakeState();
    this.delivering = true;
    let delivered: boolean;
    try {
      delivered = await this.target.deliver(renderEventBatch(batch, remaining));
    } catch {
      delivered = false;
    } finally {
      this.delivering = false;
    }
    if (this.stopped) return;

    if (!delivered) {
      // Not a wake after all: give the count back and keep the events (newer ones of the same key win).
      this.wakeState.wakes = Math.max(0, this.wakeState.wakes - 1);
      this.saveWakeState();
      const newer = this.queue;
      this.queue = new Map(batch.map((e) => [e.key, e]));
      for (const [key, event] of newer) {
        this.queue.delete(key);
        this.queue.set(key, event);
      }
      this.schedule(this.retryMs);
      return;
    }

    const deliveredAt = this.now();
    this.lastDeliveryAt = deliveredAt;
    for (const event of batch) this.lastDeliveredAt.set(event.key, deliveredAt);
    this.pruneDelivered(deliveredAt);
    this.log?.record({
      type: "wake",
      action: "wake",
      outcome: "info",
      detail: `${batch.length} event(s): ${summarizeKinds(batch)} (${this.wakeState.wakes}/${limit} today)`,
    });
    if (this.queue.size > 0) {
      this.schedule(this.retryMs);
    } else {
      this.firstQueuedAt = null;
    }
  }

  private pruneDelivered(now: number): void {
    for (const [key, at] of this.lastDeliveredAt) {
      if (now - at >= this.cooldownMs) this.lastDeliveredAt.delete(key);
    }
  }

  private rollDay(): void {
    const today = localDay(this.now());
    if (this.wakeState.day !== today) this.wakeState = { day: today, wakes: 0 };
  }

  private loadWakeState(): WakeState {
    const fresh: WakeState = { day: localDay(this.now()), wakes: 0 };
    if (!this.statePath) return fresh;
    try {
      const raw = JSON.parse(fs.readFileSync(this.statePath, "utf-8")) as Partial<WakeState>;
      if (raw.day === fresh.day && typeof raw.wakes === "number" && Number.isFinite(raw.wakes) && raw.wakes >= 0) {
        return { day: raw.day, wakes: Math.floor(raw.wakes) };
      }
    } catch {
      // no state yet
    }
    return fresh;
  }

  private saveWakeState(): void {
    if (!this.statePath) return;
    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.statePath, JSON.stringify(this.wakeState) + "\n", { encoding: "utf-8", mode: 0o600 });
    } catch {
      // best effort: the in-memory count still applies for this run
    }
  }
}

function summarizeKinds(events: OrchestratorEvent[]): string {
  const counts = new Map<string, number>();
  for (const e of events) counts.set(e.kind, (counts.get(e.kind) ?? 0) + 1);
  return [...counts].map(([kind, n]) => (n > 1 ? `${kind}×${n}` : kind)).join(", ");
}
