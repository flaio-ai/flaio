import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { must } from "./team-fixtures.js";
import type { SessionAttention } from "../../contracts/live-sessions.js";
import type { AnswerResult } from "../../agents/attention/tracker.js";
import { _clearPlanStepTitles, recordPlanStepTitle, type PlanSession } from "../../orchestrator/plan.js";
import { answerLocally, localLiveStore, startLocalLive, withSessionAttention } from "./local-live.js";
import { buildNeedsYou } from "./needs-you.js";
import { resetTeamStore, teamStore } from "./team-store.js";

class FakeSession extends EventEmitter {
  openAttention: SessionAttention[] = [];
  answers: unknown[] = [];
  result: AnswerResult = { ok: true };
  async answerAttention(_requestId: string, answer: unknown): Promise<AnswerResult> {
    this.answers.push(answer);
    return this.result;
  }
  set(list: SessionAttention[]) {
    this.openAttention = list;
    this.emit("attention", list);
  }
}

const q = (requestId: string): SessionAttention => ({ kind: "question", text: "Which DB?", requestId, createdAt: 1, options: ["Postgres", "SQLite"] });

let sessions: PlanSession[] = [];
const instances = new Map<string, FakeSession>();
const listeners = new Set<() => void>();
let stop: (() => void) | null = null;

function start(orchestratorId: string | null = null) {
  stop = startLocalLive({
    listSessions: () => sessions,
    getSession: (id) => instances.get(id) ?? null,
    getOrchestratorSessionId: () => orchestratorId,
    subscribeSessions: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  });
}
const changed = () => listeners.forEach((l) => l());
const ps = (id: string, patch: Partial<PlanSession> = {}): PlanSession => ({ id, status: "running", driverName: "claude", displayName: "Claude Code", ...patch });

beforeEach(() => _clearPlanStepTitles());
afterEach(() => {
  stop?.();
  stop = null;
  sessions = [];
  instances.clear();
  listeners.clear();
  resetTeamStore();
});

describe("local live tracking", () => {
  it("follows each session's open attention and forgets closed sessions", () => {
    sessions = [ps("s1")];
    instances.set("s1", new FakeSession());
    start();
    must(instances.get("s1")).set([q("r1")]);
    expect(localLiveStore.getState().attention.s1).toHaveLength(1);
    sessions = [];
    changed();
    expect(localLiveStore.getState().attention).toEqual({});
    // the listener is gone with the session
    expect(must(instances.get("s1")).listenerCount("attention")).toBe(0);
  });

  it("builds the orchestrator's plan from the sessions it started; a child waiting on you is blocked", () => {
    sessions = [ps("o"), ps("c1", { parentSessionId: "o" })];
    instances.set("o", new FakeSession());
    instances.set("c1", new FakeSession());
    recordPlanStepTitle("c1", "Add login form");
    start("o");
    expect(localLiveStore.getState().plan?.plan.steps).toEqual([{ id: "c1", title: "Add login form", status: "running", childSessionId: "c1" }]);
    must(instances.get("c1")).set([q("r1")]);
    expect(localLiveStore.getState().plan?.plan.steps[0]?.status).toBe("blocked");
  });
});

describe("answerLocally", () => {
  it("types the answer into your session and records that you answered", async () => {
    const session = new FakeSession();
    const [item] = buildNeedsYou({ local: [{ sessionId: "s1", label: "flaio", attention: [q("r1")] }], team: [], myUid: null });
    const result = await answerLocally(must(item), { type: "option", option: "SQLite" }, session, () => 7);
    expect(result).toEqual({ ok: true });
    expect(session.answers).toEqual([{ type: "option", option: "SQLite" }]);
    expect(teamStore.getState().answered[0]).toMatchObject({ by: "you", answer: "SQLite", at: 7 });
  });

  it("shows why it could not answer", async () => {
    const session = new FakeSession();
    session.result = { ok: false, error: "stale" };
    const [item] = buildNeedsYou({ local: [{ sessionId: "s1", label: "flaio", attention: [q("r1")] }], team: [], myUid: null });
    await answerLocally(must(item), { type: "text", text: "x" }, session);
    expect(Object.values(teamStore.getState().pending)[0]).toEqual({ state: "failed", error: "the prompt is no longer on screen" });
    expect(await answerLocally(must(item), { type: "text", text: "x" }, null)).toEqual({ ok: false, error: "session_gone" });
  });
});

describe("withSessionAttention", () => {
  it("sets a session's open list on a copy", () => {
    const before = { s1: [q("r1")] };
    expect(withSessionAttention(before, "s2", [q("r2")])).toEqual({ s1: [q("r1")], s2: [q("r2")] });
    expect(before).toEqual({ s1: [q("r1")] });
  });

  it("drops a session whose list is empty, and ignores an unknown one", () => {
    expect(withSessionAttention({ s1: [q("r1")] }, "s1", [])).toEqual({});
    expect(withSessionAttention({}, "s9", [])).toEqual({});
  });
});

describe("answerLocally failures", () => {
  it("reports write_failed when the session throws while answering", async () => {
    const throwing = new FakeSession();
    throwing.answerAttention = () => {
      throw new Error("pty closed");
    };
    const item = must(buildNeedsYou({ local: [{ sessionId: "s1", label: "app", attention: [q("r1")] }], team: [], myUid: null })[0]);
    expect(await answerLocally(item, { type: "option", option: "Postgres" }, throwing)).toEqual({ ok: false, error: "write_failed" });
    expect(teamStore.getState().pending[item.key]).toEqual({ state: "failed", error: "could not type into the session" });
  });
});
