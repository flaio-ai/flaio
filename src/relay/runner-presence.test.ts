import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { block, jobMsg, ORCH } from "../orchestrator/board-tickets/__tests__/desk-rig.js";
import type { BoardTicketDesk } from "../orchestrator/board-tickets/desk.js";
import { boardTicketLink } from "../orchestrator/board-tickets/link.js";
import { adoptTicketSession } from "../orchestrator/board-tickets/adopt.js";
import type { OrchestratorEvent } from "../orchestrator/events.js";
import { startOrchestrator, stopOrchestrator, wasStartedByOrchestrator } from "../orchestrator/index.js";
import { orchestratorStore } from "../orchestrator/orchestrator-store.js";
import { appStore } from "../store/app-store.js";
import { settingsStore } from "../store/settings-store.js";
import type { JobRunner } from "./jobs/job-runner.js";
import { createJobSession } from "./jobs/job-session.js";
import { RelayClient } from "./relay-client.js";
import type { CliToRelayMsg, RelayToCliMsg } from "./relay-protocol.js";
import { ticketTracker } from "./ticket-tracker.js";

interface ClientInternals {
  ws: { readyState: number; bufferedAmount: number; send: (raw: string) => void } | null;
  registerRunner(): Promise<void>;
  clearRunnerHeartbeat(): void;
  boardTickets: BoardTicketDesk;
  jobRunner: JobRunner;
  handleMessage(msg: RelayToCliMsg): void;
}

let sent: CliToRelayMsg[];
let client: ClientInternals;
let offered: OrchestratorEvent[];
let project: string;

const ofType = <T extends CliToRelayMsg["type"]>(type: T) => sent.filter((m) => m.type === type) as Extract<CliToRelayMsg, { type: T }>[];

const setEnabled = (enabled: boolean) =>
  settingsStore.setState((s) => ({ config: { ...s.config, orchestrator: { ...s.config.orchestrator, enabled } } }));

beforeEach(() => {
  project = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-presence-"));
  sent = [];
  offered = [];
  // The interval never fires in a test: every heartbeat seen here was sent because something changed.
  client = new RelayClient({ runnerHeartbeatMs: 3_600_000 }) as unknown as ClientInternals;
  client.ws = { readyState: 1, bufferedAmount: 0, send: (raw) => sent.push(JSON.parse(raw) as CliToRelayMsg) };
  setEnabled(true);
  orchestratorStore.setState({ phase: "off", sessionId: null });
  boardTicketLink.setState({
    offerEvent: (event) => {
      offered.push(event);
      return "queued";
    },
  });
});

afterEach(async () => {
  client.clearRunnerHeartbeat();
  // Before the orchestrator goes away: a ticket still held then would start its plan session.
  client.boardTickets.dropAll();
  client.jobRunner.dispose();
  setEnabled(false);
  orchestratorStore.setState({ phase: "off", sessionId: null });
  boardTicketLink.setState({ offerEvent: null });
  appStore.getState().sessions.forEach((s) => appStore.getState().closeSession(s.id));
  await ticketTracker.flush();
  fs.rmSync(project, { recursive: true, force: true });
});

describe("what a machine reports about its orchestrator", () => {
  it("registers with the capability and heartbeats at once when the orchestrator starts or stops running", async () => {
    await client.registerRunner();
    expect(ofType("cli_runner_register")[0]?.runner).toMatchObject({ capabilities: ["orchestrator_handoff"], orchestrator: { running: false } });

    orchestratorStore.setState({ phase: "starting" });
    expect(ofType("cli_runner_heartbeat")).toEqual([]);
    orchestratorStore.setState({ phase: "running", sessionId: ORCH });
    orchestratorStore.setState({ phase: "restarting" });
    expect(ofType("cli_runner_heartbeat").map((m) => m.orchestratorRunning)).toEqual([true, false]);
  });

  it("says running only while it is enabled in the settings too", async () => {
    orchestratorStore.setState({ phase: "running", sessionId: ORCH });
    await client.registerRunner();
    expect(ofType("cli_runner_register")[0]?.runner.orchestrator).toEqual({ running: true });
    setEnabled(false);
    expect(ofType("cli_runner_heartbeat").map((m) => m.orchestratorRunning)).toEqual([false]);
  });

  it("stops reporting with the connection", async () => {
    await client.registerRunner();
    client.clearRunnerHeartbeat();
    orchestratorStore.setState({ phase: "running", sessionId: ORCH });
    expect(ofType("cli_runner_heartbeat")).toEqual([]);
  });
});

describe("a ticket assigned from the board reaches the relay client", () => {
  beforeEach(() => orchestratorStore.setState({ phase: "running", sessionId: ORCH }));

  it("is held, listed with the active jobs, claimed again on a reconnect, and dropped by a cancel", async () => {
    client.handleMessage(jobMsg(project, { handoff: block() }));
    expect(ofType("cli_job_claimed").map((m) => [m.sessionId, m.handoff])).toEqual([["", { outcome: "accepted" }]]);
    expect(offered.map((e) => e.kind)).toEqual(["work_item_assigned"]);

    await client.registerRunner();
    expect(ofType("cli_runner_register")[0]?.activeJobIds).toEqual(["job1"]);
    expect(ofType("cli_job_claimed")).toHaveLength(2);
    orchestratorStore.setState({ phase: "restarting" });
    expect(ofType("cli_runner_heartbeat")[0]).toMatchObject({ activeJobs: 1, activeJobIds: ["job1"] });

    client.handleMessage({ type: "relay_cancel_job", jobId: "job1", ticketId: "t1", reason: "stopped" });
    expect(offered.map((e) => e.kind)).toEqual(["work_item_assigned", "work_item_withdrawn"]);
    expect(boardTicketLink.getState().desk?.heldTicket("t1")).toBeNull();
  });

  describe("and the orchestrator goes away", () => {
    const declined = { handoffReport: { outcome: "declined", reason: "orchestrator_off" } };
    const heldThen = (change: () => void) => {
      const runJob = vi.spyOn(client.jobRunner, "runJob").mockResolvedValue(null);
      client.handleMessage(jobMsg(project, { handoff: block() }));
      change();
      return runJob;
    };

    it.each<[string, () => void]>([
      ["it is switched off in the settings", () => setEnabled(false)],
      ["its session was ended or closed", () => orchestratorStore.setState({ phase: "stopped", sessionId: null })],
      ["it could not be restarted", () => ["restarting", "error"].forEach((phase) => orchestratorStore.setState({ phase: phase as "restarting" | "error" }))],
    ])("%s: the plan session starts at once", (_name, change) => {
      const runJob = heldThen(change);
      expect(runJob.mock.calls.map(([msg, options]) => [msg.job.id, options])).toEqual([["job1", declined]]);
      expect(client.boardTickets.heldTicket("t1")).toBeNull();
    });

    it("a restart keeps the ticket, and the running orchestrator is told again", () => {
      const runJob = heldThen(() => orchestratorStore.setState({ phase: "restarting", sessionId: null }));
      expect(offered).toHaveLength(1);
      orchestratorStore.setState({ phase: "running", sessionId: ORCH });
      expect(offered.map((e) => e.kind)).toEqual(["work_item_assigned", "work_item_assigned"]);
      expect(client.boardTickets.heldTicket("t1")).not.toBeNull();
      expect(runJob).not.toHaveBeenCalled();
    });

    it("Flaio quitting starts nothing", () => {
      const runJob = heldThen(() => orchestratorStore.setState({ phase: "off", sessionId: null }));
      expect(runJob).not.toHaveBeenCalled();
      expect(client.boardTickets.heldTicket("t1")).not.toBeNull();
    });
  });

  it("keeps what is known of the ticket when a cancel names a replaced job", async () => {
    ticketTracker.upsert("t1", { originalCwd: project, status: "done" });
    client.handleMessage(jobMsg(project, { handoff: block(), id: "job2" }));
    client.handleMessage({ type: "relay_cancel_job", jobId: "job1", ticketId: "t1", reason: "stopped" });
    await vi.waitFor(() => expect(ticketTracker.get("t1")).toBeDefined());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ticketTracker.get("t1")?.status).toBe("done");
    expect(boardTicketLink.getState().desk?.heldTicket("t1")?.msg.job.id).toBe("job2");
  });
});

describe("the session of an assigned ticket in the app store", () => {
  it("is the orchestrator's child, started by it, and leaves the user's focus alone", () => {
    const own = createJobSession("claude", project, { print: false });
    const session = createJobSession("claude", project, { print: false, forOrchestrator: true });
    if (!own || !session) throw new Error("no session");
    orchestratorStore.setState({ phase: "running", sessionId: ORCH });
    adoptTicketSession(session.id, "PAY-12: Fix login");
    const { sessions, activeSessionId } = appStore.getState();
    expect(activeSessionId).toBe(own.id);
    expect(sessions.find((s) => s.id === own.id)).toMatchObject({ startedBy: "job" });
    expect(sessions.find((s) => s.id === session.id)).toMatchObject({ startedBy: "orchestrator", parentSessionId: ORCH });
    expect(wasStartedByOrchestrator(session.id)).toBe(true);
    expect(wasStartedByOrchestrator(own.id)).toBe(false);
  });
});

describe("the orchestrator's inbox", () => {
  it("is offered assigned tickets from its start until it stops, and not when it is disabled", async () => {
    settingsStore.setState((s) => ({ config: { ...s.config, orchestrator: { ...s.config.orchestrator, driver: "no-such-agent" } } }));
    boardTicketLink.setState({ offerEvent: null });
    await startOrchestrator({ postNotification: async () => {} });
    expect(boardTicketLink.getState().offerEvent).not.toBeNull();
    stopOrchestrator();
    expect(boardTicketLink.getState().offerEvent).toBeNull();

    setEnabled(false);
    await startOrchestrator({ postNotification: async () => {} });
    expect(boardTicketLink.getState().offerEvent).toBeNull();
    stopOrchestrator();
  });
});
