// How an orchestrator's plan reads in the TUI: progress for the ◎ row and
// header, a status glyph and title for each ↳ step, and the steps whose
// session has closed (they stay in the tree as one-line entries).

import {
  planProgress,
  type OrchestratorPlan,
  type OrchestratorPlanStep,
  type OrchestratorPlanStepStatus,
} from "../contracts/live-sessions.js";

export const STEP_GLYPHS: Record<OrchestratorPlanStepStatus, string> = {
  pending: "·",
  running: "▸",
  blocked: "!",
  done: "✓",
  failed: "✗",
};

export const STEP_COLORS: Record<OrchestratorPlanStepStatus, string> = {
  pending: "gray",
  running: "green",
  blocked: "#FFA500",
  done: "green",
  failed: "red",
};

/** "▰▰▱▱" — done steps filled, `cells` wide. Empty for an empty plan. */
export function planBar(plan: OrchestratorPlan, cells = 8): string {
  const { done, total } = planProgress(plan);
  if (total === 0 || cells <= 0) return "";
  const filled = Math.round((done / total) * cells);
  return "▰".repeat(filled) + "▱".repeat(cells - filled);
}

/** "2/4 done · 1 blocked" (failed and blocked counts only when non-zero). */
export function planSummary(plan: OrchestratorPlan): string {
  const p = planProgress(plan);
  const parts = [`${p.done}/${p.total} done`];
  if (p.blocked > 0) parts.push(`${p.blocked} blocked`);
  if (p.failed > 0) parts.push(`${p.failed} failed`);
  return parts.join(" · ");
}

/** Short form for the 20-column sidebar row: "▰▱▱▱ 1/3 · 1 blocked", "▰▰▱▱ 2/4 done". */
export function planSummaryShort(plan: OrchestratorPlan): string {
  const p = planProgress(plan);
  const trouble = p.blocked > 0 ? ` · ${p.blocked} blocked` : p.failed > 0 ? ` · ${p.failed} failed` : " done";
  return `${planBar(plan, 4)} ${p.done}/${p.total}${trouble}`;
}

/** The step a session runs, if the plan has one for it. */
export function stepForSession(plan: OrchestratorPlan | null | undefined, sessionId: string): OrchestratorPlanStep | null {
  return plan?.steps.find((s) => s.childSessionId === sessionId) ?? null;
}

/** Steps with no live session: closed ones keep their outcome in the tree, pending ones have not started. */
export function closedSteps(plan: OrchestratorPlan | null | undefined): OrchestratorPlanStep[] {
  return plan ? plan.steps.filter((s) => !s.childSessionId) : [];
}

/** "▸ Add login form" for a ↳ row. */
export function stepLine(step: OrchestratorPlanStep): string {
  return `${STEP_GLYPHS[step.status]} ${step.title}`;
}
