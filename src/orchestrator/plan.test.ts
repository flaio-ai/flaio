import { beforeEach, describe, expect, it } from "vitest";
import type { OrchestratorPlan, OrchestratorPlanStep } from "../contracts/live-sessions.js";
import {
  PlanTracker,
  _clearPlanStepTitles,
  closedStep,
  mergePlanSteps,
  recordPlanStepTitle,
  stepStatusFor,
  stepTitleFrom,
  trimPlanSteps,
  type PlanSession,
} from "./plan.js";

function child(id: string, patch: Partial<PlanSession> = {}): PlanSession {
  return { id, status: "running", driverName: "claude", displayName: "Claude Code", parentSessionId: "orch", ...patch };
}

function setup() {
  const sessions: PlanSession[] = [{ id: "orch", status: "running", driverName: "claude", displayName: "Orchestrator" }];
  const attention = new Map<string, number>();
  const emitted: Array<{ sessionId: string; plan: OrchestratorPlan }> = [];
  let orchestratorId: string | null = "orch";
  let t = 100;
  const tracker = new PlanTracker({
    getOrchestratorSessionId: () => orchestratorId,
    listSessions: () => sessions,
    openAttention: (id) => attention.get(id) ?? 0,
    emit: (sessionId, plan) => emitted.push({ sessionId, plan }),
    now: () => ++t,
  });
  return { tracker, sessions, attention, emitted, setOrchestrator: (id: string | null) => (orchestratorId = id) };
}

beforeEach(() => _clearPlanStepTitles());

describe("PlanTracker", () => {
  it("emits nothing until the orchestrator splits work", () => {
    const { tracker, emitted } = setup();
    tracker.update();
    expect(emitted).toEqual([]);
  });

  it("emits a step per started session, titled from its prompt", () => {
    const { tracker, sessions, emitted } = setup();
    recordPlanStepTitle("s1", "\nFix the login redirect\nDetails: ...");
    recordPlanStepTitle("s2", "Add tests for the billing page");
    sessions.push(child("s1"), child("s2", { status: "starting" }), child("other", { parentSessionId: undefined }));
    tracker.update();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.sessionId).toBe("orch");
    expect(emitted[0]!.plan.steps).toEqual([
      { id: "s1", title: "Fix the login redirect", status: "running", childSessionId: "s1" },
      { id: "s2", title: "Add tests for the billing page", status: "running", childSessionId: "s2" },
    ]);
  });

  it("emits only the diff: unchanged recomputes send nothing, a step change sends the new plan", () => {
    const { tracker, sessions, attention, emitted } = setup();
    sessions.push(child("s1"));
    tracker.update();
    tracker.update();
    expect(emitted).toHaveLength(1);

    attention.set("s1", 1);
    tracker.update();
    expect(emitted.at(-1)!.plan.steps[0]!.status).toBe("blocked");

    attention.set("s1", 0);
    sessions[1] = child("s1", { status: "waiting_input" });
    tracker.update();
    expect(emitted.at(-1)!.plan.steps[0]!.status).toBe("done");
    expect(emitted).toHaveLength(3);
    expect(emitted[2]!.plan.updatedAt).toBeGreaterThan(emitted[0]!.plan.updatedAt);
  });

  it("keeps a closed step with its outcome", () => {
    const { tracker, sessions, emitted } = setup();
    sessions.push(child("s1"), child("s2"));
    tracker.update();
    sessions[2] = child("s2", { status: "exited", exitCode: 1 });
    tracker.update();
    expect(emitted.at(-1)!.plan.steps.map((s) => s.status)).toEqual(["running", "failed"]);
    sessions.splice(1, 2);
    tracker.update();
    expect(emitted.at(-1)!.plan.steps).toEqual([
      { id: "s1", title: "Claude Code", status: "done" },
      { id: "s2", title: "Claude Code", status: "failed" },
    ]);
  });

  it("starts over for a new orchestrator session and resends after reconnect", () => {
    const { tracker, sessions, emitted, setOrchestrator } = setup();
    sessions.push(child("s1"));
    tracker.update();
    tracker.resend();
    expect(emitted).toHaveLength(2);
    setOrchestrator("orch2");
    tracker.update();
    expect(tracker.current()).toBeNull();
    tracker.resend();
    expect(emitted).toHaveLength(2);
  });
});

describe("step helpers", () => {
  it("maps session states to step statuses", () => {
    expect(stepStatusFor(child("a", { status: "waiting_permission" }), 0)).toBe("blocked");
    expect(stepStatusFor(child("a", { status: "exited", exitCode: 0 }), 0)).toBe("done");
    expect(stepStatusFor(child("a", { status: "exited", exitSignal: 9 }), 0)).toBe("failed");
    expect(stepStatusFor(child("a", { status: "idle" }), 0)).toBe("pending");
  });

  it("caps titles and ignores empty prompts", () => {
    expect(stepTitleFrom("x".repeat(500))!.length).toBe(200);
    expect(stepTitleFrom("  \n ")).toBeNull();
    expect(stepTitleFrom(undefined)).toBeNull();
  });
});

describe("plan step helpers", () => {
  const step = (id: string, status: OrchestratorPlanStep["status"], child = true): OrchestratorPlanStep => ({
    id,
    title: id,
    status,
    ...(child ? { childSessionId: id } : {}),
  });

  it("closedStep keeps a finished outcome, makes a running step done, and drops the session", () => {
    expect(closedStep(step("a", "failed"))).toEqual(step("a", "failed", false));
    expect(closedStep(step("a", "running"))).toEqual(step("a", "done", false));
    expect(closedStep(step("a", "blocked", false))).toEqual(step("a", "done", false));
  });

  it("mergePlanSteps keeps known steps in place, updates or closes them, and appends new ones", () => {
    const merged = mergePlanSteps([step("a", "running"), step("b", "running")], [step("c", "running"), step("a", "blocked")]);
    expect(merged).toEqual([step("a", "blocked"), step("b", "done", false), step("c", "running")]);
    expect(mergePlanSteps([], [])).toEqual([]);
  });

  it("trimPlanSteps drops the oldest finished steps first, then the oldest of the rest", () => {
    const steps = [step("r1", "running"), step("d1", "done"), step("r2", "running"), step("f1", "failed"), step("r3", "running")];
    expect(trimPlanSteps(steps, 4).map((s) => s.id)).toEqual(["r1", "r2", "f1", "r3"]);
    expect(trimPlanSteps(steps, 2).map((s) => s.id)).toEqual(["r2", "r3"]);
    expect(trimPlanSteps(steps, 10)).toEqual(steps);
  });
});
