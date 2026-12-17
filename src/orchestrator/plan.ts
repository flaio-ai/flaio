// ---------------------------------------------------------------------------
// The orchestrator's plan, as the web shows it (cli_orchestrator_plan).
//
// The orchestrator splits work by starting sessions (start_session): each
// session it starts is one step, titled from its first prompt. A step's
// status follows its session: running, blocked (waiting for a permission or
// a person's answer), done (its turn ended with nothing asked, or it ended
// cleanly) or failed (it ended with an error). PlanTracker recomputes the plan
// on every change and emits it only when it differs from the last one sent.
// ---------------------------------------------------------------------------

import {
  LIVE_SESSION_LIMITS,
  type OrchestratorPlan,
  type OrchestratorPlanStep,
  type OrchestratorPlanStepStatus,
} from "../contracts/live-sessions.js";
import type { SessionState } from "../store/app-store.js";

/** Titles of steps, recorded when the orchestrator starts a session. */
const stepTitles = new Map<string, string>();

/** First non-empty line of `text`, capped to a step title. */
export function stepTitleFrom(text: string | undefined): string | null {
  const line = (text ?? "")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l !== "");
  if (!line) return null;
  const max = LIVE_SESSION_LIMITS.stepTitle;
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}

/** Record the title of the step a session runs (start_session, from its prompt). */
export function recordPlanStepTitle(sessionId: string, prompt: string | undefined): void {
  const title = stepTitleFrom(prompt);
  // eslint-disable-next-line functional/immutable-data -- module registry of step titles: edge state, written only here
  if (title) stepTitles.set(sessionId, title);
}

/** Test helper. */
export function _clearPlanStepTitles(): void {
  // eslint-disable-next-line functional/immutable-data -- module registry of step titles: edge state, cleared only here
  stepTitles.clear();
}

/** The fields of a session the plan reads. */
export type PlanSession = Pick<
  SessionState,
  "id" | "status" | "detailedStatus" | "exitCode" | "exitSignal" | "parentSessionId" | "displayName" | "driverName"
>;

/** Status of the step a session runs. */
export function stepStatusFor(session: PlanSession, openAttention: number): OrchestratorPlanStepStatus {
  if (session.status === "exited") {
    const failed = (session.exitCode !== undefined && session.exitCode !== 0) || session.exitSignal !== undefined;
    return failed ? "failed" : "done";
  }
  if (openAttention > 0) return "blocked";
  if (session.status === "waiting_permission" || session.detailedStatus?.state === "waiting_permission") return "blocked";
  if (session.status === "waiting_input") return "done";
  if (session.status === "idle") return "pending";
  return "running";
}

export interface PlanTrackerDeps {
  getOrchestratorSessionId: () => string | null;
  listSessions: () => readonly PlanSession[];
  /** Number of open attention items of a session. */
  openAttention: (sessionId: string) => number;
  /** Send the plan of orchestrator session `sessionId`. */
  emit: (sessionId: string, plan: OrchestratorPlan) => void;
  now?: () => number;
}

const isFinished = (step: OrchestratorPlanStep): boolean => step.status === "done" || step.status === "failed";

/** A step whose session was closed keeps its last outcome; one closed mid-run counts as done. It no longer names a session. */
export function closedStep(step: OrchestratorPlanStep): OrchestratorPlanStep {
  const { childSessionId: _closed, ...rest } = step;
  return isFinished(step) ? rest : { ...rest, status: "done" };
}

/**
 * The steps after a recompute: known steps keep their place (updated from
 * their live session, or closed when it is gone), new live steps follow in
 * the order given.
 */
export function mergePlanSteps(
  previous: readonly OrchestratorPlanStep[],
  live: readonly OrchestratorPlanStep[],
): OrchestratorPlanStep[] {
  const liveById = new Map(live.map((step) => [step.id, step] as const));
  const previousIds = new Set(previous.map((step) => step.id));
  const known = previous.map((step) => liveById.get(step.id) ?? closedStep(step));
  const added = live.filter((step) => !previousIds.has(step.id));
  // Through a Map: a repeated id keeps its first place and its last value.
  return [...new Map([...known, ...added].map((step) => [step.id, step] as const)).values()];
}

/** At most `max` steps: the oldest finished steps go first, then the oldest of the rest. */
export function trimPlanSteps(steps: readonly OrchestratorPlanStep[], max: number): OrchestratorPlanStep[] {
  if (steps.length <= max) return [...steps];
  const excess = steps.length - max;
  const droppedFinished = new Set(steps.filter(isFinished).slice(0, excess));
  const rest = steps.filter((step) => !droppedFinished.has(step));
  return rest.slice(Math.max(0, rest.length - max));
}

export class PlanTracker {
  private orchestratorId: string | null = null;
  /** Steps in the order the orchestrator started them. */
  private steps: readonly OrchestratorPlanStep[] = [];
  private lastKey = "";
  private lastPlan: OrchestratorPlan | null = null;
  private readonly now: () => number;

  constructor(private readonly deps: PlanTrackerDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Recompute the plan; emits when it changed. Never throws. */
  update(): void {
    try {
      this.recompute();
    } catch {
      // A plan is a view: a failure here must never break the session flow.
    }
  }

  /** Send the current plan again (after a relay reconnect). */
  resend(): void {
    if (this.orchestratorId && this.lastPlan && this.lastPlan.steps.length > 0) {
      this.deps.emit(this.orchestratorId, this.lastPlan);
    }
  }

  /** The plan last emitted, or null. */
  current(): { sessionId: string; plan: OrchestratorPlan } | null {
    return this.orchestratorId && this.lastPlan ? { sessionId: this.orchestratorId, plan: this.lastPlan } : null;
  }

  private recompute(): void {
    const orchestratorId = this.deps.getOrchestratorSessionId();
    if (orchestratorId !== this.orchestratorId) {
      // A new (or no) orchestrator session starts with an empty plan.
      this.orchestratorId = orchestratorId;
      this.steps = [];
      this.lastKey = "";
      this.lastPlan = null;
    }
    if (!orchestratorId) return;

    const live = this.deps
      .listSessions()
      .filter((session) => session.parentSessionId === orchestratorId && session.id !== orchestratorId)
      .map((session) => this.liveStep(session));
    this.steps = trimPlanSteps(mergePlanSteps(this.steps, live), LIVE_SESSION_LIMITS.planSteps);
    if (this.steps.length === 0) return;

    const steps = this.steps.map((step) => ({ ...step }));
    const key = JSON.stringify(steps);
    if (key === this.lastKey) return;
    this.lastKey = key;
    this.lastPlan = { steps, updatedAt: this.now() };
    this.deps.emit(orchestratorId, this.lastPlan);
  }

  /** The step of a live session the orchestrator started. */
  private liveStep(session: PlanSession): OrchestratorPlanStep {
    const status = stepStatusFor(session, this.deps.openAttention(session.id));
    const title = stepTitles.get(session.id) ?? stepTitleFrom(session.displayName) ?? session.driverName;
    return { id: session.id, title, status, childSessionId: session.id };
  }
}
