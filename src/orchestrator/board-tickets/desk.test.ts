import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOARD_TICKET_PICKUP_TIMEOUT_MS } from "../../contracts/board-ticket.js";
import { RelayToCliMsgSchema } from "../../relay/relay-message-schemas.js";
import type { RelayRunJobMsg } from "../../relay/relay-protocol.js";
import { block, deskRig, jobMsg, type DeskRig, type JobMsgOptions } from "./__tests__/desk-rig.js";

let tmp: string;
let rig: DeskRig;

const assigned = (options: JobMsgOptions = {}) => jobMsg(tmp, { handoff: block(), ...options });
const reports = () => rig.claims().map((claim) => [claim.jobId, claim.sessionId, claim.handoff]);
const cancel = (jobId: string) => rig.desk.cancel({ type: "relay_cancel_job", jobId, ticketId: "t1", reason: "stopped" });

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "flaio-desk-"));
  rig = deskRig();
});

afterEach(async () => {
  rig.dispose();
  vi.useRealTimers();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("a relay_run_job arrives", () => {
  it("row 1: a job without a block, or not of kind plan, runs as today with a claim that has no report", async () => {
    await rig.desk.take(jobMsg(tmp));
    await rig.desk.take(assigned({ id: "job2", kind: "implement", ticket: { id: "t2" } }));
    expect(rig.sessions).toHaveLength(2);
    expect(rig.claims()).toHaveLength(2);
    expect(rig.claims().every((claim) => !("handoff" in claim))).toBe(true);
    expect(rig.events()).toEqual([]);
    expect(rig.adopted).toEqual([]);
  });

  it("row 1: a malformed block is no block", async () => {
    const parsed = RelayToCliMsgSchema.parse({ ...jobMsg(tmp), handoff: { to: "orchestrator", useWorktreeToImplement: "yes", sentAt: 1 } });
    await rig.desk.take(parsed as RelayRunJobMsg);
    expect(rig.sessions).toHaveLength(1);
    expect(rig.claims()[0]).not.toHaveProperty("handoff");
  });

  it("row 1: a job without a block drops the held ticket and runs", async () => {
    await rig.desk.take(assigned());
    await rig.desk.take(jobMsg(tmp, { id: "job2" }));
    expect(rig.desk.heldTicket("t1")).toBeNull();
    expect(rig.desk.activeJobIds()).toEqual(["job2"]);
    expect(rig.sessions).toHaveLength(1);
    expect(rig.events()).toEqual([]);
  });

  it("row 2: the same job again repeats the accepted claim and nothing else", async () => {
    await rig.desk.take(assigned());
    await rig.desk.take(assigned());
    expect(reports()).toEqual([
      ["job1", "", { outcome: "accepted" }],
      ["job1", "", { outcome: "accepted" }],
    ]);
    expect(rig.desk.activeJobIds()).toEqual(["job1"]);
    expect(rig.inbox.pending()).toHaveLength(1);
    expect(rig.sessions).toEqual([]);
  });

  it("row 3: a job for a ticket held under another job id replaces the entry and its timer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await rig.desk.take(assigned());
    vi.advanceTimersByTime(BOARD_TICKET_PICKUP_TIMEOUT_MS - 1000);
    await rig.desk.take(assigned({ id: "job2" }));
    expect(rig.desk.activeJobIds()).toEqual(["job2"]);
    expect(rig.desk.activeJobCount()).toBe(1);
    expect(rig.lines()).toEqual([expect.stringContaining("work_item_assigned ticket=t1 job=job2")]);

    vi.advanceTimersByTime(5000);
    expect(rig.sessions).toEqual([]);
    expect(rig.desk.heldTicket("t1")?.msg.job.id).toBe("job2");

    expect(cancel("job1")).toBe(false);
    expect(rig.desk.heldTicket("t1")?.msg.job.id).toBe("job2");
    expect(rig.lines()).toHaveLength(1);
  });

  it("row 4: an earlier session of the ticket is still attached", async () => {
    await rig.desk.take(jobMsg(tmp));
    await rig.desk.take(assigned({ id: "job2" }));
    expect(reports().at(-1)).toEqual(["job2", "session-2", { outcome: "declined", reason: "session_exists" }]);
    expect(rig.events()).toEqual([]);
  });

  it("row 5: the orchestrator is not running", async () => {
    rig.state.running = false;
    await rig.desk.take(assigned());
    expect(reports()).toEqual([["job1", "session-1", { outcome: "declined", reason: "orchestrator_off" }]]);
    expect(rig.sessions[0]?.spawned?.permissionMode).toBe("plan");
  });

  it("row 5: its inbox is gone", async () => {
    rig.inbox.stop();
    await rig.desk.take(assigned());
    expect(reports()).toEqual([["job1", "session-1", { outcome: "declined", reason: "orchestrator_off" }]]);
  });

  it("row 6: today's wakes are used up", async () => {
    rig.state.limit = 0;
    await rig.desk.take(assigned());
    expect(reports()).toEqual([["job1", "session-1", { outcome: "declined", reason: "orchestrator_busy" }]]);
    expect(rig.desk.heldTicket("t1")).toBeNull();
  });

  it("row 7: otherwise the ticket is held, listed as active, and starts no session", async () => {
    await rig.desk.take(assigned());
    expect(rig.claims()).toEqual([
      { type: "cli_job_claimed", jobId: "job1", ticketId: "t1", runnerId: "runner-a", sessionId: "", handoff: { outcome: "accepted" } },
    ]);
    expect(rig.desk.activeJobIds()).toEqual(["job1"]);
    expect(rig.desk.activeJobCount()).toBe(1);
    expect(rig.sessions).toEqual([]);
    expect(await fs.readdir(tmp)).toEqual([]);
  });
});

describe("a held ticket", () => {
  it("gets its plan session when the orchestrator does not start it in time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await rig.desk.take(assigned());
    vi.advanceTimersByTime(BOARD_TICKET_PICKUP_TIMEOUT_MS - 1);
    expect(rig.desk.activeJobIds()).toEqual(["job1"]);
    vi.advanceTimersByTime(1);
    expect(rig.desk.activeJobIds()).toEqual(["job1"]);
    vi.useRealTimers();
    await vi.waitFor(() => expect(rig.sessions[0]?.spawned?.permissionMode).toBe("plan"));
    expect(reports().at(-1)).toEqual(["job1", "session-1", { outcome: "declined", reason: "orchestrator_timeout" }]);
    expect(rig.lines()).toEqual(["work_item_withdrawn ticket=t1 reason=timeout"]);
    await expect(rig.desk.start("t1", { mode: "plan" })).rejects.toThrow(/not waiting/);
  });

  it("is dropped by a cancel of its job, and the orchestrator is told", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await rig.desk.take(assigned({ ticket: { key: "PAY-12" } }));
    expect(cancel("job1")).toBe(true);
    expect(rig.desk.activeJobIds()).toEqual([]);
    expect(rig.lines()).toEqual(["work_item_withdrawn ticket=t1 key=PAY-12 reason=stopped"]);
    vi.advanceTimersByTime(BOARD_TICKET_PICKUP_TIMEOUT_MS * 2);
    expect(rig.sessions).toEqual([]);
  });

  it("is no longer reported as withdrawn once it is assigned again", async () => {
    await rig.desk.take(assigned());
    cancel("job1");
    await rig.desk.take(assigned({ id: "job2" }));
    expect(rig.lines()).toEqual([expect.stringMatching(/^work_item_assigned .*job=job2/)]);
  });

  it("gets its plan session at once when the orchestrator is gone", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await rig.desk.take(assigned());
    await rig.desk.take(assigned({ id: "job2", ticket: { id: "t2" } }));
    rig.state.running = false;
    rig.desk.orchestratorChanged("gone");
    vi.useRealTimers();
    await vi.waitFor(() => expect(rig.sessions.map((s) => s.spawned?.permissionMode)).toEqual(["plan", "plan"]));
    expect(rig.desk.heldTicket("t1")).toBeNull();
    expect(rig.lines()).toEqual([]);
    const declined = { outcome: "declined", reason: "orchestrator_off" };
    expect(reports().slice(2).map(([jobId, , handoff]) => [jobId, handoff]).toSorted()).toEqual([["job1", declined], ["job2", declined]]);
  });

  it("stays held while the orchestrator restarts, and is offered again when it runs", async () => {
    await rig.desk.take(assigned());
    const push = vi.spyOn(rig.inbox, "push");
    rig.desk.orchestratorChanged("away");
    expect(push).not.toHaveBeenCalled();
    rig.desk.orchestratorChanged("running");
    expect(push.mock.calls.map(([event]) => [event.kind, event.key])).toEqual([["work_item_assigned", "work_item_assigned:t1"]]);
    expect(rig.lines()).toEqual([expect.stringContaining("work_item_assigned ticket=t1 job=job1")]);
    expect(rig.desk.activeJobIds()).toEqual(["job1"]);
    expect(rig.sessions).toEqual([]);
    expect(reports()).toHaveLength(1);
  });

  it("gets its plan session when the orchestrator is back but can no longer be woken today", async () => {
    await rig.desk.take(assigned());
    rig.state.limit = 0;
    rig.desk.orchestratorChanged("running");
    await vi.waitFor(() => expect(reports().at(-1)).toEqual(["job1", "session-1", { outcome: "declined", reason: "orchestrator_busy" }]));
    expect(rig.desk.heldTicket("t1")).toBeNull();
  });

  it("is claimed again after a reconnect, and forgotten when the relay is switched off", async () => {
    await rig.desk.take(assigned());
    rig.desk.repeatClaims();
    expect(reports()).toHaveLength(2);
    expect(reports()[1]).toEqual(["job1", "", { outcome: "accepted" }]);
    rig.desk.dropAll();
    expect(rig.desk.activeJobIds()).toEqual([]);
    expect(rig.events()).toEqual([]);
  });
});

describe("the orchestrator starts a held ticket", () => {
  const brief = () => fs.readFile(path.join(tmp, ".flaio/ticket/brief.md"), "utf-8");

  it("implement: runs the job as an implementation with the block's worktree flag, under the orchestrator", async () => {
    await rig.desk.take(assigned({ ticket: { key: "PAY-12" } }));
    const sessionId = await rig.desk.start("t1", { mode: "implement", note: "Start with the tests." });
    expect(sessionId).toBe("session-1");
    expect(reports().at(-1)).toEqual(["job1", "session-1", { outcome: "started", mode: "implement" }]);
    expect(rig.worktreeAsked).toEqual([true]);
    expect(rig.adopted).toEqual([["session-1", "PAY-12: Fix login"]]);
    expect(rig.tracker.get("t1")?.orchestratorOwned).toBe(true);

    const [session] = rig.sessions;
    expect(session?.forOrchestrator).toBe(true);
    expect(session?.spawned?.permissionMode).toBe("acceptEdits");
    const prompt = session?.spawned?.prompt ?? "";
    expect(prompt).toContain("Job: implement");
    expect(prompt.endsWith("\nNote from the orchestrator:\nStart with the tests.")).toBe(true);
    expect(`${prompt}\n${await brief()}`).not.toMatch(/do not modify files/i);
  });

  it("implement: does not say a plan was approved, because there is none", async () => {
    await rig.desk.take(assigned());
    await rig.desk.start("t1", { mode: "implement" });
    const prompt = rig.sessions[0]?.spawned?.prompt ?? "";
    expect(prompt).not.toContain("plan has been approved");
    expect(prompt).toContain("There is no approved plan. Implement the ticket from its brief");
  });

  it("an implement job after an approved plan still says so", async () => {
    await rig.desk.take(jobMsg(tmp, { kind: "implement" }));
    expect(rig.sessions[0]?.spawned?.prompt).toContain("The plan has been approved. Implement it");
  });

  it("shows a hostile title without anything that acts on a terminal or hides in it", async () => {
    const title = "Fix\u001b]52;c;ZXZpbA==\u0007 \u001b[2Jlo\u200bgin\u202e\u2066\r\nnow\u0000\u007f\u009b31m\u2028\ufeffok\u200d";
    await rig.desk.take(assigned({ ticket: { key: "PAY-12", title } }));
    await rig.desk.start("t1", { mode: "plan" });
    expect(rig.adopted).toEqual([["session-1", "PAY-12: Fix login now ok"]]);
  });

  it("implement: follows the block when it asks for no worktree", async () => {
    await rig.desk.take(assigned({ handoff: block({ useWorktreeToImplement: false }), ticket: { useWorktree: true, key: "PAY-12" } }));
    await rig.desk.start("t1", { mode: "implement" });
    expect(rig.sessions[0]?.spawned?.prompt).toContain("Put PAY-12 in the pull request title and body.");
    expect(rig.worktreeAsked).toEqual([false]);
  });

  it("plan: runs the job unchanged", async () => {
    await rig.desk.take(assigned());
    await rig.desk.start("t1", { mode: "plan" });
    expect(reports().at(-1)).toEqual(["job1", "session-1", { outcome: "started", mode: "plan" }]);
    expect(rig.worktreeAsked).toEqual([false]);
    expect(rig.sessions[0]?.spawned?.permissionMode).toBe("plan");
    expect(rig.sessions[0]?.spawned?.prompt).toContain("Do not modify files");
    expect(rig.sessions[0]?.spawned?.prompt).not.toContain("Note from the orchestrator");
  });

  it("never lets the timeout start a second session", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await rig.desk.take(assigned());
    await rig.desk.start("t1", { mode: "plan" });
    vi.advanceTimersByTime(BOARD_TICKET_PICKUP_TIMEOUT_MS * 2);
    expect(rig.sessions).toHaveLength(1);
    expect(reports()).toHaveLength(2);
  });

  it("answers a re-sent job, and a reconnect, with the claim of the running session", async () => {
    await rig.desk.take(assigned());
    await rig.desk.start("t1", { mode: "implement" });
    await rig.desk.take(assigned());
    rig.desk.repeatClaims();
    expect(reports().slice(-2)).toEqual([
      ["job1", "session-1", { outcome: "started", mode: "implement" }],
      ["job1", "session-1", { outcome: "started", mode: "implement" }],
    ]);
    expect(rig.sessions).toHaveLength(1);
    expect(rig.tracker.get("t1")?.orchestratorOwned).toBe(true);
  });

  it("keeps the job active while its session is set up, counts it, and lets a cancel stop it", async () => {
    const gate = { open: () => {} };
    rig.state.worktreeReady = new Promise<void>((resolve) => (gate.open = resolve));
    await rig.desk.take(assigned());
    const starting = rig.desk.start("t1", { mode: "implement" });
    expect(rig.desk.activeJobIds()).toEqual(["job1"]);
    expect(rig.desk.startingCount()).toBe(1);
    expect(cancel("job1")).toBe(false);
    expect(rig.runner.cancelJob({ type: "relay_cancel_job", jobId: "job1", ticketId: "t1", reason: "stopped" })).toBe(true);
    gate.open();
    await expect(starting).rejects.toThrow(/did not start/);
    expect(rig.desk.startingCount()).toBe(0);
    expect(rig.sessions).toEqual([]);
  });

  it("rejects when the agent cannot start, after the relay was told", async () => {
    rig.state.failStart = true;
    await rig.desk.take(assigned());
    await expect(rig.desk.start("t1", { mode: "implement" })).rejects.toThrow(/did not start/);
    expect(rig.sent.at(-1)).toMatchObject({ type: "cli_job_failed", jobId: "job1", error: expect.stringContaining("spawn failed") });
    expect(rig.desk.activeJobIds()).toEqual([]);
  });
});

describe("later jobs of a ticket the orchestrator started", () => {
  const finishPlan = async () => {
    await rig.desk.take(assigned({ ticket: { key: "PAY-12" } }));
    await rig.desk.start("t1", { mode: "plan" });
  };
  const implement = () => jobMsg(tmp, { id: "job2", kind: "implement", ticket: { key: "PAY-12" } });

  it("stay the orchestrator's, which is told once", async () => {
    await finishPlan();
    await rig.desk.take(implement());
    expect(rig.claims().at(-1)).not.toHaveProperty("handoff");
    expect(rig.adopted.at(-1)).toEqual(["session-2", "PAY-12: Fix login"]);
    expect(rig.sessions[1]?.forOrchestrator).toBe(true);
    const phaseStarted = "work_item_phase_started ticket=t1 key=PAY-12 job=job2 phase=implement session=session-2";
    expect(rig.lines()).toEqual([phaseStarted]);
    const push = vi.spyOn(rig.inbox, "push");
    await rig.desk.take(implement());
    expect(push).not.toHaveBeenCalled();
  });

  it("run as today when the orchestrator is not running", async () => {
    await finishPlan();
    rig.state.running = false;
    await rig.desk.take(implement());
    expect(rig.adopted).toHaveLength(1);
    expect(rig.sessions[1]?.forOrchestrator).toBe(false);
    expect(rig.lines()).toEqual([]);
  });

  it("are the user's again after a fallback, or after a new plan start without the orchestrator", async () => {
    await finishPlan();
    await rig.desk.take(assigned({ id: "job2" }));
    expect(rig.claims().at(-1)?.handoff).toEqual({ outcome: "declined", reason: "session_exists" });
    expect(rig.tracker.get("t1")?.orchestratorOwned).toBe(false);

    rig.tracker.upsert("t1", { orchestratorOwned: true });
    await rig.desk.take(jobMsg(tmp, { id: "job3" }));
    expect(rig.tracker.get("t1")?.orchestratorOwned).toBe(false);
    expect(rig.sessions.at(-1)?.forOrchestrator).toBe(false);
  });
});
