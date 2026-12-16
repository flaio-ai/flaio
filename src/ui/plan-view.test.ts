import { describe, expect, it } from "vitest";
import type { OrchestratorPlan, OrchestratorPlanStepStatus } from "../contracts/live-sessions.js";
import { closedSteps, planBar, planSummary, planSummaryShort, stepForSession, stepLine } from "./plan-view.js";

const planOf = (...statuses: OrchestratorPlanStepStatus[]): OrchestratorPlan => ({
  updatedAt: 0,
  steps: statuses.map((status, i) => ({ id: `s${i}`, title: `Step ${i}`, status, ...(i % 2 === 0 ? { childSessionId: `c${i}` } : {}) })),
});

describe("planSummary", () => {
  it("lists done, then blocked and failed counts when they are non-zero", () => {
    expect(planSummary(planOf("done", "blocked", "failed", "running"))).toBe("1/4 done · 1 blocked · 1 failed");
  });

  it("shows only the done count for a plan with no trouble, including an empty plan", () => {
    expect(planSummary(planOf("done", "pending"))).toBe("1/2 done");
    expect(planSummary(planOf())).toBe("0/0 done");
  });
});

describe("planBar and planSummaryShort", () => {
  it("fills done cells and is empty for an empty plan", () => {
    expect(planBar(planOf("done", "pending"), 4)).toBe("▰▰▱▱");
    expect(planBar(planOf(), 4)).toBe("");
  });

  it("prefers blocked over failed in the short form", () => {
    expect(planSummaryShort(planOf("done", "blocked", "failed", "pending"))).toBe("▰▱▱▱ 1/4 · 1 blocked");
    expect(planSummaryShort(planOf("done", "done"))).toBe("▰▰▰▰ 2/2 done");
  });
});

describe("steps", () => {
  it("finds a session's step and the steps with no session", () => {
    const plan = planOf("running", "pending", "done");
    expect(stepForSession(plan, "c2")?.id).toBe("s2");
    expect(closedSteps(plan).map((s) => s.id)).toEqual(["s1"]);
    expect(stepLine(plan.steps[0])).toBe("▸ Step 0");
  });

  it("handles a missing plan", () => {
    expect(stepForSession(null, "c0")).toBeNull();
    expect(closedSteps(undefined)).toEqual([]);
  });
});
