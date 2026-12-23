import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityLog } from "./activity-log.js";
import type { OrchestratorEvent } from "./events.js";
import { OrchestratorInbox, type InboxOptions } from "./inbox.js";

const ORCH = "session-1";
const ALL = ["session_waiting_input", "session_waiting_permission", "session_exited", "session_stuck", "phase_complete"];

interface Rig {
  inbox: OrchestratorInbox;
  delivered: string[];
  log: ActivityLog;
  state: { idle: boolean; sessionId: string | null; wakeOn: string[]; limit: number; deliverOk: boolean };
}

function rig(options: Partial<InboxOptions> = {}): Rig {
  const state = { idle: true, sessionId: ORCH as string | null, wakeOn: [...ALL], limit: 50, deliverOk: true };
  const delivered: string[] = [];
  const log = new ActivityLog({ filePath: null });
  const inbox = new OrchestratorInbox({
    target: {
      sessionId: () => state.sessionId,
      isIdle: () => state.idle,
      deliver: async (prompt) => {
        if (!state.deliverOk) return false;
        delivered.push(prompt);
        return true;
      },
    },
    getWakeOn: () => state.wakeOn,
    getDailyLimit: () => state.limit,
    log,
    statePath: null,
    debounceMs: 3000,
    maxWaitMs: 15_000,
    retryMs: 2000,
    cooldownMs: 30_000,
    minGapMs: 5000,
    ...options,
  });
  return { inbox, delivered, log, state };
}

function ev(kind: string, sessionId: string | null, extra: Partial<OrchestratorEvent> = {}): OrchestratorEvent {
  return { kind, key: `${kind}:${sessionId ?? "-"}`, at: Date.now(), sessionId, ...extra };
}

const eventLines = (prompt: string) => prompt.split("\n").filter((l) => /^\d+\. /.test(l));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 5, 1, 10, 0, 0));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("OrchestratorInbox", () => {
  it("drops kinds that are not in wakeOn", async () => {
    const r = rig();
    r.state.wakeOn = ["session_exited"];
    expect(r.inbox.push(ev("session_waiting_input", "session-2"))).toBe("filtered");
    expect(r.inbox.push(ev("made_up_kind", "session-2"))).toBe("filtered");
    expect(r.inbox.push(ev("session_exited", "session-2"))).toBe("queued");
    await vi.advanceTimersByTimeAsync(3000);
    expect(r.delivered).toHaveLength(1);
    expect(eventLines(r.delivered[0] as string)).toEqual([expect.stringMatching(/^1\. session_exited .*session=session-2/)]);
  });

  it("lets events about assigned tickets through whatever wakeOn lists, and refuses them at the daily limit", async () => {
    const r = rig();
    r.state.wakeOn = [];
    r.state.limit = 1;
    expect(r.inbox.push(ev("work_item_assigned", null))).toBe("queued");
    await vi.advanceTimersByTimeAsync(3000);
    expect(r.delivered).toHaveLength(1);
    expect(r.inbox.push(ev("work_item_assigned", null, { key: "other" }))).toBe("refused");
    expect(r.inbox.pending()).toEqual([]);
    // Every other kind waits for tomorrow, as before.
    r.state.wakeOn = ["session_exited"];
    expect(r.inbox.push(ev("session_exited", "session-2"))).toBe("queued");
  });

  it("never wakes the orchestrator for events about its own session", async () => {
    const r = rig();
    expect(r.inbox.push(ev("session_waiting_input", ORCH))).toBe("self");
    expect(r.inbox.push(ev("session_exited", ORCH))).toBe("self");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.delivered).toEqual([]);
    expect(r.inbox.pending()).toEqual([]);
  });

  it("drops a queued event that turns out to be about the orchestrator when it is delivered", async () => {
    const r = rig();
    r.state.sessionId = null; // not running yet when the event arrives
    expect(r.inbox.push(ev("session_waiting_input", "session-5"))).toBe("queued");
    r.state.sessionId = "session-5"; // the orchestrator session got that id
    await vi.advanceTimersByTimeAsync(10_000);
    expect(r.delivered).toEqual([]);
    expect(r.inbox.pending()).toEqual([]);
  });

  it("debounces: events close together become ONE prompt", async () => {
    const r = rig();
    r.inbox.push(ev("session_waiting_input", "session-2"));
    await vi.advanceTimersByTimeAsync(2000);
    r.inbox.push(ev("session_exited", "session-3", { fields: { exitCode: 1 } }));
    await vi.advanceTimersByTimeAsync(2000);
    expect(r.delivered).toEqual([]); // 4s after the first, but only 2s after the latest
    r.inbox.push(ev("phase_complete", null, { key: "phase_complete:T-1:j1", fields: { ticket: "T-1" }, untrusted: { summary: "done" } }));
    await vi.advanceTimersByTimeAsync(3000);
    expect(r.delivered).toHaveLength(1);
    const prompt = r.delivered[0] as string;
    expect(prompt).toMatch(/^\[Flaio events\] 3 new events\./);
    expect(eventLines(prompt)).toEqual([
      expect.stringMatching(/^1\. session_waiting_input .*session=session-2$/),
      expect.stringMatching(/^2\. session_exited .*session=session-3 exitCode=1$/),
      expect.stringMatching(/^3\. phase_complete .*ticket=T-1 summary=<<<done>>>$/),
    ]);
    expect(r.inbox.wakesToday()).toBe(1);
  });

  it("does not hold a batch back forever while events keep coming", async () => {
    const r = rig();
    for (let i = 0; i < 10; i++) {
      r.inbox.push(ev("session_waiting_input", `session-${10 + i}`));
      await vi.advanceTimersByTimeAsync(2000);
    }
    // maxWaitMs (15s) passed although no 3s quiet gap ever occurred
    expect(r.delivered.length).toBeGreaterThanOrEqual(1);
  });

  it("de-duplicates: a newer event with the same key replaces the queued one", async () => {
    const r = rig();
    r.inbox.push(ev("session_waiting_input", "session-2", { fields: { detail: "old" } }));
    r.inbox.push(ev("session_exited", "session-3"));
    r.inbox.push(ev("session_waiting_input", "session-2", { fields: { detail: "new" } }));
    expect(r.inbox.pending()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(3000);
    const lines = eventLines(r.delivered[0] as string);
    expect(lines).toHaveLength(2);
    // the replaced key moves to the end, with the newer content
    expect(lines[1]).toMatch(/session_waiting_input .*detail=new$/);
  });

  it("delivers only while the orchestrator is idle, then delivers everything that queued up", async () => {
    const r = rig();
    r.state.idle = false;
    r.inbox.push(ev("session_exited", "session-2"));
    await vi.advanceTimersByTimeAsync(20_000);
    r.inbox.push(ev("session_exited", "session-3"));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(r.delivered).toEqual([]);
    expect(r.inbox.wakesToday()).toBe(0);

    r.state.idle = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(r.delivered).toHaveLength(1);
    expect(eventLines(r.delivered[0] as string)).toHaveLength(2);
  });

  it("waits while the orchestrator session is not running", async () => {
    const r = rig();
    r.state.sessionId = null;
    r.inbox.push(ev("session_exited", "session-2"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(r.delivered).toEqual([]);
    r.state.sessionId = ORCH;
    await vi.advanceTimersByTimeAsync(2000);
    expect(r.delivered).toHaveLength(1);
  });

  it("drops events that are stale when their turn comes", async () => {
    const r = rig();
    let waiting = true;
    r.state.idle = false;
    r.inbox.push(ev("session_waiting_input", "session-2", { isStale: () => !waiting }));
    r.inbox.push(ev("session_exited", "session-3"));
    await vi.advanceTimersByTimeAsync(5000);
    waiting = false; // session-2 went back to work
    r.state.idle = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(eventLines(r.delivered[0] as string)).toEqual([expect.stringMatching(/session_exited/)]);

    // a batch made only of stale events is no wake at all
    r.inbox.push(ev("session_waiting_input", "session-4", { isStale: () => true }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.delivered).toHaveLength(1);
    expect(r.inbox.wakesToday()).toBe(1);
  });

  it("keeps a minimum gap between two deliveries", async () => {
    const r = rig();
    r.inbox.push(ev("session_exited", "session-2"));
    await vi.advanceTimersByTimeAsync(3000);
    expect(r.delivered).toHaveLength(1);
    r.inbox.push(ev("session_exited", "session-3"), );
    await vi.advanceTimersByTimeAsync(1000);
    expect(r.delivered).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(6000);
    expect(r.delivered).toHaveLength(2);
  });

  it("does not deliver the same key twice within the cooldown; the newer event waits", async () => {
    const r = rig();
    r.inbox.push(ev("session_waiting_input", "session-2"));
    await vi.advanceTimersByTimeAsync(3000);
    expect(r.delivered).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(6000);
    r.inbox.push(ev("session_waiting_input", "session-2"));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(r.delivered).toHaveLength(1); // 24s after the first delivery: still cooling down
    await vi.advanceTimersByTimeAsync(10_000);
    expect(r.delivered).toHaveLength(2);
  });

  it("enforces the daily wake limit, logs it once, and resumes the next day", async () => {
    const r = rig({ minGapMs: 0, cooldownMs: 0 });
    r.state.limit = 2;
    for (let i = 0; i < 2; i++) {
      r.inbox.push(ev("session_exited", `session-${20 + i}`));
      await vi.advanceTimersByTimeAsync(3000);
    }
    expect(r.delivered).toHaveLength(2);

    r.inbox.push(ev("session_exited", "session-30"));
    await vi.advanceTimersByTimeAsync(3000);
    r.inbox.push(ev("session_exited", "session-31"));
    await vi.advanceTimersByTimeAsync(3000);
    expect(r.delivered).toHaveLength(2);
    expect(r.inbox.pending()).toHaveLength(2);
    const refusals = r.log.entries().filter((e) => e.outcome === "refused");
    expect(refusals).toHaveLength(1);
    expect(refusals[0]?.detail).toMatch(/daily wake limit reached \(2\)/);

    // next local day: the held events go out as one batch
    await vi.advanceTimersByTimeAsync(15 * 60 * 60 * 1000);
    expect(r.delivered).toHaveLength(3);
    expect(eventLines(r.delivered[2] as string)).toHaveLength(2);
    expect(r.inbox.wakesToday()).toBe(1);
  });

  it("a limit of 0 never wakes the orchestrator", async () => {
    const r = rig();
    r.state.limit = 0;
    r.inbox.push(ev("session_exited", "session-2"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.delivered).toEqual([]);
  });

  it("keeps the day's wake count across a restart", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-orch-inbox-"));
    try {
      const statePath = path.join(dir, "o", "wake-state.json");
      const a = rig({ statePath });
      a.inbox.push(ev("session_exited", "session-2"));
      await vi.advanceTimersByTimeAsync(3000);
      expect(a.inbox.wakesToday()).toBe(1);
      a.inbox.stop();

      const b = rig({ statePath });
      expect(b.inbox.wakesToday()).toBe(1);
      b.state.limit = 1;
      b.inbox.push(ev("session_exited", "session-3"));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(b.delivered).toEqual([]);

      // a count from another day is ignored
      fs.writeFileSync(statePath, JSON.stringify({ day: "2020-01-01", wakes: 99 }));
      expect(rig({ statePath }).inbox.wakesToday()).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives the wake back and keeps the events when the prompt could not be submitted", async () => {
    const r = rig();
    r.state.deliverOk = false;
    r.inbox.push(ev("session_exited", "session-2"));
    await vi.advanceTimersByTimeAsync(3000);
    expect(r.delivered).toEqual([]);
    expect(r.inbox.wakesToday()).toBe(0);
    expect(r.inbox.pending()).toHaveLength(1);
    r.state.deliverOk = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(r.delivered).toHaveLength(1);
    expect(r.inbox.wakesToday()).toBe(1);
  });

  it("splits a large backlog into batches and says more will follow", async () => {
    const r = rig({ maxBatch: 3, minGapMs: 0 });
    for (let i = 0; i < 7; i++) r.inbox.push(ev("session_exited", `session-${40 + i}`));
    await vi.advanceTimersByTimeAsync(3000);
    expect(eventLines(r.delivered[0] as string)).toHaveLength(3);
    expect(r.delivered[0]).toMatch(/\(4 more events will follow/);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(r.delivered.map((p) => eventLines(p).length)).toEqual([3, 3, 1]);
  });

  it("bounds the queue by dropping the oldest events", () => {
    const r = rig({ maxQueue: 3 });
    r.state.idle = false;
    for (let i = 0; i < 5; i++) r.inbox.push(ev("session_exited", `session-${50 + i}`));
    expect(r.inbox.pending().map((e) => e.sessionId)).toEqual(["session-52", "session-53", "session-54"]);
  });

  it("accepts kinds from future sources without any change to delivery", async () => {
    const r = rig();
    r.state.wakeOn = ["schedule_tick", "ci_failed"];
    r.inbox.push({ kind: "schedule_tick", key: "schedule:sch1:1", at: Date.now(), fields: { schedule: "sch1" }, untrusted: { instruction: "Check the nightly build" } });
    r.inbox.push({ kind: "ci_failed", key: "platform:evt_1", at: Date.now(), fields: { repo: "acme/api", pr: 12 }, untrusted: { title: "CI failed on main" } });
    await vi.advanceTimersByTimeAsync(3000);
    expect(eventLines(r.delivered[0] as string)).toEqual([
      expect.stringMatching(/^1\. schedule_tick .*schedule=sch1 instruction=<<<Check the nightly build>>>$/),
      expect.stringMatching(/^2\. ci_failed .*repo=acme\/api pr=12 title=<<<CI failed on main>>>$/),
    ]);
  });

  it("logs each wake and stops cleanly", async () => {
    const r = rig();
    r.inbox.push(ev("session_exited", "session-2"));
    r.inbox.push(ev("session_exited", "session-3"));
    await vi.advanceTimersByTimeAsync(3000);
    expect(r.log.entries().at(-1)).toMatchObject({ type: "wake", action: "wake", detail: "2 event(s): session_exited×2 (1/50 today)" });
    r.inbox.push(ev("session_exited", "session-4"));
    r.inbox.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.delivered).toHaveLength(1);
    expect(r.inbox.push(ev("session_exited", "session-5"))).toBe("filtered");
  });
});
