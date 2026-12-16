// The orchestrator's plan on this process's session rows: the second line of
// the ◎ and ↳ rows, the steps listed after the tree, and the header label.

import type { OrchestratorPlan, OrchestratorPlanStep } from "../contracts/live-sessions.js";
import type { SessionState } from "../store/app-store.js";
import { closedSteps, planSummary, planSummaryShort, stepForSession, stepLine } from "./plan-view.js";
import type { SessionRow } from "./session-rows.js";

/** The local orchestrator's plan and the session that owns it. */
export interface SessionPlan {
  sessionId: string;
  plan: OrchestratorPlan;
}

/** Second line of a row from the plan, or null to keep `agent · activity`. */
export function planLineFor(sessionId: string, role: string, plan: SessionPlan | null | undefined): string | null {
  if (!plan || plan.plan.steps.length === 0) return null;
  if (role === "orchestrator" && sessionId === plan.sessionId) return planSummaryShort(plan.plan);
  if (role === "child") {
    const step = stepForSession(plan.plan, sessionId);
    return step ? stepLine(step) : null;
  }
  return null;
}

/** Steps whose session closed, listed after the last row of the orchestrator's tree (none after other rows). */
export function closedStepsAfterRow(rows: readonly SessionRow[], index: number, plan: SessionPlan | null): OrchestratorPlanStep[] {
  const role = rows[index]?.role;
  const next = rows[index + 1];
  const endsTree = plan !== null && (role === "orchestrator" || role === "child") && (!next || next.role !== "child");
  return endsTree ? closedSteps(plan.plan) : [];
}

/** "plan 2/4 done · 1 blocked" in the header of the orchestrator that owns a non-empty plan. */
export function activePlanLabel(session: SessionState | undefined, plan: SessionPlan | null): string | null {
  return session?.isOrchestrator && plan?.sessionId === session.id && plan.plan.steps.length > 0 ? `plan ${planSummary(plan.plan)}` : null;
}
