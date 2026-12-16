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
  if (title) stepTitles.set(sessionId, title);
}

/** Test helper. */
export function _clearPlanStepTitles(): void {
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

interface StepRecord {
  step: OrchestratorPlanStep;
}

export class PlanTracker {
  private orchestratorId: string | null = null;
  /** Steps in the order the orchestrator started them (Map keeps insertion order). */
  private steps = new Map<string, StepRecord>();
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
      this.steps = new Map();
      this.lastKey = "";
      this.lastPlan = null;
    }
    if (!orchestratorId) return;

    const live = new Set<string>();
    for (const session of this.deps.listSessions()) {
      if (session.parentSessionId !== orchestratorId || session.id === orchestratorId) continue;
      live.add(session.id);
      const status = stepStatusFor(session, this.deps.openAttention(session.id));
      const title = stepTitles.get(session.id) ?? stepTitleFrom(session.displayName) ?? session.driverName;
      this.steps.set(session.id, { step: { id: session.id, title, status, childSessionId: session.id } });
    }
    // A step whose session was closed keeps its last outcome; one closed mid-run counts as done.
    for (const [id, record] of this.steps) {
      if (live.has(id)) continue;
      if (record.step.status !== "done" && record.step.status !== "failed") {
        record.step = { ...record.step, status: "done" };
      }
      delete record.step.childSessionId;
    }
    this.trim();
    if (this.steps.size === 0) return;

    const steps = [...this.steps.values()].map((r) => ({ ...r.step }));
    const key = JSON.stringify(steps);
    if (key === this.lastKey) return;
    this.lastKey = key;
    this.lastPlan = { steps, updatedAt: this.now() };
    this.deps.emit(orchestratorId, this.lastPlan);
  }

  /** Keep at most the step limit, dropping the oldest finished steps first. */
  private trim(): void {
    const max = LIVE_SESSION_LIMITS.planSteps;
    if (this.steps.size <= max) return;
    for (const [id, record] of this.steps) {
      if (this.steps.size <= max) break;
      if (record.step.status === "done" || record.step.status === "failed") this.steps.delete(id);
    }
    for (const id of this.steps.keys()) {
      if (this.steps.size <= max) break;
      this.steps.delete(id);
    }
  }
}
