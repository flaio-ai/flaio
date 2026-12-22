import type { AskProductResult } from "../contracts/ask-product.js";
import { CARRY_ON, unanswered } from "./frame.js";

export const ASKS_PER_HOUR = 5;
export const COOLDOWN_MS = 60_000;
const HOUR_MS = 60 * 60_000;

interface SessionUse {
  asked: readonly number[];
  pending: boolean;
  calm: { until: number; result: AskProductResult } | null;
}

const unused: SessionUse = { asked: [], pending: false, calm: null };

const COOLING: ReadonlySet<AskProductResult["status"]> = new Set(["not_available", "busy", "timed_out"]);

export class AskLimits {
  private uses: ReadonlyMap<string, SessionUse> = new Map();

  constructor(private readonly now: () => number = Date.now) {}

  begin(sessionId: string): AskProductResult | null {
    const use = this.useOf(sessionId);
    const at = this.now();
    if (use.calm && use.calm.until > at) return use.calm.result;
    if (use.pending) return unanswered("busy", "Your last question to the product agent is still open. Wait for it.");
    const asked = use.asked.filter((when) => when > at - HOUR_MS);
    if (asked.length >= ASKS_PER_HOUR) {
      return unanswered("refused", `This session has asked the product agent ${ASKS_PER_HOUR} times this hour. ${CARRY_ON}`);
    }
    this.set(sessionId, { asked: [...asked, at], pending: true, calm: null });
    return null;
  }

  finish(sessionId: string, result: AskProductResult): void {
    const calm = COOLING.has(result.status) ? { until: this.now() + COOLDOWN_MS, result } : null;
    this.set(sessionId, { ...this.useOf(sessionId), pending: false, calm });
  }

  forget(sessionId: string): void {
    this.uses = new Map([...this.uses].filter(([id]) => id !== sessionId));
  }

  private useOf(sessionId: string): SessionUse {
    return this.uses.get(sessionId) ?? unused;
  }

  private set(sessionId: string, use: SessionUse): void {
    this.uses = new Map([...this.uses, [sessionId, use]]);
  }
}
