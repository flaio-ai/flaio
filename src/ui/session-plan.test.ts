import { describe, expect, it } from "vitest";
import type { OrchestratorPlan } from "../contracts/live-sessions.js";
import type { SessionState } from "../store/app-store.js";
import { activePlanLabel, closedStepsAfterRow, planLineFor } from "./session-plan.js";
import type { SessionRow, SessionRowRole } from "./session-rows.js";

const plan: OrchestratorPlan = {
  steps: [
    { id: "a", title: "Add login", status: "running", childSessionId: "c1" },
    { id: "b", title: "Docs", status: "done" },
  ],
  updatedAt: 1,
};
const owned = { sessionId: "o", plan };
const session = (id: string, patch: Partial<SessionState> = {}): SessionState => ({ id, driverName: "claude", displayName: "Claude Code", cwd: "/w", status: "running", ...patch });
const row = (id: string, role: SessionRowRole): SessionRow => ({ session: session(id), index: 0, role });

describe("planLineFor", () => {
  it("shows progress on the orchestrator and the step on a child", () => {
    expect(planLineFor("o", "orchestrator", owned)).toBe("▰▰▱▱ 1/2 done");
    expect(planLineFor("c1", "child", owned)).toBe("▸ Add login");
  });

  it("keeps the default line without a plan", () => {
    expect(planLineFor("o", "orchestrator", undefined)).toBeNull();
  });
});

describe("closedStepsAfterRow", () => {
  const rows = [row("o", "orchestrator"), row("c1", "child"), row("p", "plain")];

  it("lists steps with no session after the last row of the tree only", () => {
    expect(closedStepsAfterRow(rows, 0, owned)).toEqual([]);
    expect(closedStepsAfterRow(rows, 1, owned).map((s) => s.id)).toEqual(["b"]);
    expect(closedStepsAfterRow(rows, 2, owned)).toEqual([]);
    expect(closedStepsAfterRow([row("o", "orchestrator")], 0, owned).map((s) => s.id)).toEqual(["b"]);
  });

  it("lists nothing without a plan or past the end of the rows", () => {
    expect(closedStepsAfterRow(rows, 1, null)).toEqual([]);
    expect(closedStepsAfterRow(rows, 5, owned)).toEqual([]);
  });
});

describe("activePlanLabel", () => {
  it("labels the orchestrator that owns a non-empty plan", () => {
    expect(activePlanLabel(session("o", { isOrchestrator: true }), owned)).toBe("plan 1/2 done");
  });

  it("is null for another session, no session or an empty plan", () => {
    expect(activePlanLabel(session("x", { isOrchestrator: true }), owned)).toBeNull();
    expect(activePlanLabel(undefined, owned)).toBeNull();
    expect(activePlanLabel(session("o", { isOrchestrator: true }), { sessionId: "o", plan: { steps: [], updatedAt: 1 } })).toBeNull();
  });
});
