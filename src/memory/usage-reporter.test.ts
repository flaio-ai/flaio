import { describe, expect, it } from "vitest";
import { SESSION_CONTEXT_LIMITS } from "../contracts/supervisor.js";
import type { CliMemoryUsageMsg } from "../relay/relay-protocol.js";
import { MemoryUsageReporter, USAGE_FLUSH_DELAY_MS, queueUses } from "./usage-reporter.js";

function setup(opts: { connected?: boolean; throws?: boolean } = {}) {
  const state = { connected: opts.connected ?? true };
  const sent: CliMemoryUsageMsg[] = [];
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const reporter = new MemoryUsageReporter({
    send: (msg) => {
      if (opts.throws) throw new Error("socket closed");
      if (!state.connected) return false;
      sent.push(msg);
      return true;
    },
    now: () => 100,
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => {
      (h as { cleared: boolean }).cleared = true;
    },
  });
  const fire = () => {
    for (const t of timers.splice(0)) if (!t.cleared) t.fn();
  };
  return { reporter, sent, timers, fire, state };
}

describe("MemoryUsageReporter", () => {
  it("batches uses and sends them after the delay, one message per session", () => {
    const { reporter, sent, timers, fire } = setup();
    reporter.record("s1", ["a", "b"], "search");
    reporter.record("s1", ["c"], "cited", "  followed the deploy note  ");
    reporter.record("s2", ["a"], "search");
    expect(sent).toEqual([]);
    expect(timers).toHaveLength(1);
    expect(timers[0]?.ms).toBe(USAGE_FLUSH_DELAY_MS);
    fire();
    expect(sent).toEqual([
      {
        type: "cli_memory_usage",
        sessionId: "s1",
        uses: [
          { id: "a", how: "search", at: 100 },
          { id: "b", how: "search", at: 100 },
          { id: "c", how: "cited", at: 100, why: "followed the deploy note" },
        ],
      },
      { type: "cli_memory_usage", sessionId: "s2", uses: [{ id: "a", how: "search", at: 100 }] },
    ]);
  });

  it("queues a note once per session and kind", () => {
    const { reporter, sent, fire } = setup();
    expect(reporter.record("s1", ["a", "a"], "search")).toEqual(["a"]);
    fire();
    expect(reporter.record("s1", ["a"], "search")).toEqual([]);
    expect(reporter.record("s1", ["a"], "cited", "why")).toEqual(["a"]);
    fire();
    expect(sent.map((m) => m.uses.map((u) => u.how))).toEqual([["search"], ["cited"]]);
  });

  it("splits a large report into messages the relay accepts", () => {
    const { reporter, sent } = setup();
    const ids = Array.from({ length: SESSION_CONTEXT_LIMITS.idsPerMessage * 2 + 3 }, (_, i) => `n${i}`);
    reporter.record("s1", ids, "search");
    reporter.flush();
    expect(sent.map((m) => m.uses.length)).toEqual([SESSION_CONTEXT_LIMITS.idsPerMessage, SESSION_CONTEXT_LIMITS.idsPerMessage, 3]);
  });

  it("keeps uses while the relay is away and sends them on the next flush", () => {
    const { reporter, sent, fire, state } = setup({ connected: false });
    reporter.record("s1", ["a"], "cited", "why");
    fire();
    expect(sent).toEqual([]);
    expect(reporter.pendingCount("s1")).toBe(1);
    state.connected = true;
    reporter.flush();
    expect(sent).toHaveLength(1);
    expect(reporter.pendingCount()).toBe(0);
  });

  it("survives a sender that throws and keeps the uses", () => {
    const { reporter } = setup({ throws: true });
    reporter.record("s1", ["a"], "search");
    expect(() => reporter.flush()).not.toThrow();
    expect(reporter.pendingCount("s1")).toBe(1);
  });

  it("a closed session sends what it has, then is forgotten", () => {
    const { reporter, sent } = setup();
    reporter.record("s1", ["a"], "search");
    reporter.sessionClosed("s1");
    expect(sent).toHaveLength(1);
    expect(reporter.record("s1", ["a"], "search")).toEqual(["a"]);
  });

  it("drops a closed session's uses when the relay is away (no unbounded queue)", () => {
    const { reporter } = setup({ connected: false });
    reporter.record("s1", ["a"], "search");
    reporter.sessionClosed("s1");
    expect(reporter.pendingCount()).toBe(0);
  });

  it("ignores malformed ids and stops at the per-session cap", () => {
    const { reporter } = setup();
    expect(reporter.record("s1", ["", "x".repeat(129), "ok"], "search")).toEqual(["ok"]);
    const many = Array.from({ length: SESSION_CONTEXT_LIMITS.used + 10 }, (_, i) => `n${i}`);
    reporter.record("s1", many, "search");
    expect(reporter.pendingCount("s1")).toBe(SESSION_CONTEXT_LIMITS.used);
  });

  it("clear forgets everything and cancels the timer", () => {
    const { reporter, sent, timers, fire } = setup();
    reporter.record("s1", ["a"], "search");
    reporter.clear();
    expect(timers[0]?.cleared).toBe(true);
    fire();
    expect(sent).toEqual([]);
    expect(reporter.pendingCount()).toBe(0);
  });
});

describe("queueUses", () => {
  const use = (id: string, how: "cited" | "search" = "search") => ({ id, how, at: 1 });

  it("adds each (note, how) once, skipping ones queued before, without changing the input", () => {
    const first = queueUses({ pending: [], queued: new Set() }, [use("a"), use("a"), use("b")]);
    expect(first.added).toEqual([use("a"), use("b")]);
    const second = queueUses(first.usage, [use("b"), use("a", "cited"), use("c")]);
    expect(second.added).toEqual([use("a", "cited"), use("c")]);
    expect(second.usage.pending).toHaveLength(4);
    expect(first.usage.pending).toHaveLength(2);
  });

  it("adds nothing past the per-session cap, and nothing for no uses", () => {
    const queued = new Set(Array.from({ length: SESSION_CONTEXT_LIMITS.used - 1 }, (_, i) => `search\u0000n${i}`));
    expect(queueUses({ pending: [], queued }, [use("x"), use("y")]).added).toEqual([use("x")]);
    expect(queueUses({ pending: [], queued: new Set() }, []).added).toEqual([]);
  });
});
