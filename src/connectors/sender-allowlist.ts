/**
 * Sender authorisation for messaging connectors.
 *
 * A connector channel is usually shared with other people. Anyone who can
 * post there must not be able to approve a tool permission or type into the
 * user's agent session, so every inbound human message is checked against an
 * explicit allowlist of platform user ids before it reaches either path.
 *
 * The check fails closed: with no ids configured, every human message is
 * ignored.
 */

/** Why an inbound message was accepted or dropped. */
export type SenderDecision =
  /** Sent by a bot (including our own); never treated as human input. */
  | "bot"
  /** Sender is on the allowlist. */
  | "allowed"
  /** Allowlist is configured and the sender is not on it (or is unknown). */
  | "not_allowed"
  /** No allowlist is configured: all human input is ignored. */
  | "unconfigured";

/**
 * Normalize a user-supplied list of ids: accepts an array or a comma/space
 * separated string, trims, upper-cases, drops empties and duplicates.
 * Anything else (numbers, objects, null) yields an empty list.
 */
export function normalizeUserIds(input: unknown): string[] {
  let parts: unknown[];
  if (Array.isArray(input)) {
    parts = input;
  } else if (typeof input === "string") {
    parts = input.split(/[\s,]+/);
  } else {
    return [];
  }

  const seen = new Set<string>();
  for (const part of parts) {
    if (typeof part !== "string") continue;
    const id = part.trim().toUpperCase();
    if (id) seen.add(id);
  }
  return [...seen];
}

/** Immutable set of user ids permitted to drive a session. */
export class SenderAllowlist {
  private readonly ids: ReadonlySet<string>;

  constructor(ids: readonly string[]) {
    this.ids = new Set(normalizeUserIds([...ids]));
  }

  /** True when at least one id is configured. */
  get isConfigured(): boolean {
    return this.ids.size > 0;
  }

  get size(): number {
    return this.ids.size;
  }

  /**
   * Decide whether a human sender may drive a session. An unknown sender id
   * is never allowed.
   */
  decide(userId: string | undefined | null): Exclude<SenderDecision, "bot"> {
    if (!this.isConfigured) return "unconfigured";
    if (!userId) return "not_allowed";
    return this.ids.has(userId.trim().toUpperCase()) ? "allowed" : "not_allowed";
  }
}

/**
 * Allows at most one notice per key per window, so a busy channel cannot make
 * the bot spam "you are not allowed" replies.
 */
export class NoticeRateLimiter {
  private readonly lastSent = new Map<string, number>();

  constructor(
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
    private readonly maxKeys = 1000,
  ) {}

  /** Returns true (and records the send) if a notice may go out for `key`. */
  tryAcquire(key: string): boolean {
    const now = this.now();
    const last = this.lastSent.get(key);
    if (last !== undefined && now - last < this.windowMs) return false;

    // Bound memory: drop the oldest entry when the map is full.
    if (last === undefined && this.lastSent.size >= this.maxKeys) {
      const oldest = this.lastSent.keys().next();
      if (!oldest.done) this.lastSent.delete(oldest.value);
    }
    this.lastSent.delete(key);
    this.lastSent.set(key, now);
    return true;
  }

  clear(): void {
    this.lastSent.clear();
  }
}
