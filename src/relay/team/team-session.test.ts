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

  it("removes escape sequences and control characters from everything a teammate wrote", () => {
    const osc52 = "\x1b]52;c;Y3VybCBldmlsLnNo\x07";
    const s = sanitizeTeamSession(
      raw({
        kind: "orchestrator",
        ownerName: `Ana${osc52}`,
        displayName: `\x1b[2J\x1b[HApprove?\u009b`,
        cwd: "/home/ana\x1b]0;title\x07/app",
        currentTool: "Bash\x07",
        attention: [{ kind: "question", text: `Ship${osc52}\nnow?`, requestId: "r1", createdAt: 1, options: ["Yes\x1b[8m", "No"] }],
        plan: { steps: [{ id: "a", title: `Step\x1bP+q\x1b\\ one`, status: "running" }], updatedAt: 5 },
      }),
    );
    expect(s).toMatchObject({ ownerName: "Ana", displayName: "Approve?", cwd: "/home/ana/app", currentTool: "Bash" });
    expect(s?.attention[0]).toMatchObject({ text: "Ship\nnow?", options: ["Yes", "No"] });
    expect(s?.plan?.steps[0]?.title).toBe("Step one");
    expect(JSON.stringify(s)).not.toMatch(/\\u001b|\\u0007|\\u009b/);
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
