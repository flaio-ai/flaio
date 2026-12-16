import { describe, expect, it } from "vitest";
import { LIVE_SESSION_LIMITS } from "../../contracts/live-sessions.js";
import { sanitizeTeamSession, sanitizeTeamSessions, TEAM_SESSION_LIMIT } from "./team-session.js";

const raw = (patch: Record<string, unknown> = {}) => ({
  sessionId: "s1",
  ownerUid: "u-ana",
  ownerName: "Ana Ruiz",
  driverName: "claude",
  displayName: "Claude Code",
  cwd: "/home/ana/app",
  status: "running",
  cols: 100,
  rows: 30,
  ...patch,
});

describe("sanitizeTeamSession", () => {
  it("keeps the fields the Team view shows", () => {
    const s = sanitizeTeamSession(raw({ kind: "orchestrator", plan: { steps: [{ id: "a", title: "Do it", status: "running", childSessionId: "s2" }], updatedAt: 5 } }));
    expect(s).toMatchObject({ sessionId: "s1", ownerName: "Ana Ruiz", kind: "orchestrator", cols: 100, rows: 30 });
    expect(s?.plan?.steps).toHaveLength(1);
  });

  it("drops what does not parse and bounds the rest", () => {
    expect(sanitizeTeamSession(null)).toBeNull();
    expect(sanitizeTeamSession(raw({ sessionId: "" }))).toBeNull();
    expect(sanitizeTeamSession(raw({ sessionId: "x".repeat(LIVE_SESSION_LIMITS.id + 1) }))).toBeNull();
    const s = sanitizeTeamSession(raw({ cols: 9999, rows: -1, kind: "hacker", ownerName: 42, displayName: "x".repeat(5000), attention: [{ kind: "nope" }] }));
    expect(s).toMatchObject({ cols: 120, rows: 40, kind: null, ownerName: null, attention: [] });
    expect(s?.displayName.length).toBeLessThanOrEqual(200);
  });

  it("only an orchestrator carries a plan", () => {
    const plan = { steps: [{ id: "a", title: "t", status: "done" }], updatedAt: 1 };
    expect(sanitizeTeamSession(raw({ kind: "worker", plan }))?.plan).toBeNull();
  });

  it("caps a snapshot and drops duplicate ids", () => {
    const many = Array.from({ length: TEAM_SESSION_LIMIT + 20 }, (_, i) => raw({ sessionId: `s${i}` }));
    expect(sanitizeTeamSessions(many)).toHaveLength(TEAM_SESSION_LIMIT);
    expect(sanitizeTeamSessions([raw(), raw()])).toHaveLength(1);
    expect(sanitizeTeamSessions("nope")).toEqual([]);
  });
});

describe("sanitizeTeamSessions boundaries", () => {
  it("drops unparseable entries and keeps the first of each id in order", () => {
    const kept = sanitizeTeamSessions([{ sessionId: "a", status: "one" }, null, { nope: 1 }, { sessionId: "b" }, { sessionId: "a", status: "two" }]);
    expect(kept.map((s) => `${s.sessionId}:${s.status}`)).toEqual(["a:one", "b:unknown"]);
    expect(sanitizeTeamSessions([])).toEqual([]);
  });
});
