import { EventEmitter } from "node:events";
import { ClaudeDriver } from "../../../agents/drivers/claude-driver.js";
import type { AgentStatus, TicketSpawnConfig, TicketSpawnOptions } from "../../../agents/drivers/base-driver.js";
import type { RunJobHandoff } from "../../../contracts/board-ticket.js";
import type { JobKind } from "../../../contracts/agent-loop.js";
import { TicketPhaseBus } from "../../../contracts/ticket-phase-bus.js";
import { JobRunner, type JobAgentSession } from "../../../relay/jobs/job-runner.js";
import type { CliJobClaimedMsg, CliToRelayMsg, RelayRunJobMsg } from "../../../relay/relay-protocol.js";
import { TicketTracker } from "../../../relay/ticket-tracker.js";
import { ActivityLog } from "../../activity-log.js";
import { renderEventLine, type OrchestratorEvent } from "../../events.js";
import { OrchestratorInbox } from "../../inbox.js";
import { BoardTicketDesk } from "../desk.js";

export const ORCH = "session-orch";

/** The "Current task" line the relay writes for a job it sends with a handoff block (HANDOFF_BRIEF_TASK). */
export const HANDOFF_BRIEF =
  "# Fix login\n\n**Job:** named in the first prompt of this session (a plan, or the change itself). Follow the job and the rules that prompt gives.\n";

export class FakeSession extends EventEmitter implements JobAgentSession {
  status: AgentStatus = "idle";
  closed = false;
  spawned: (Omit<TicketSpawnOptions, "cwd"> & { cwd: string }) | null = null;
  constructor(
    readonly id: string,
    readonly cwd: string,
    readonly forOrchestrator: boolean,
    private readonly failStart: boolean,
  ) {
    super();
  }
  async startTicket(options: Omit<TicketSpawnOptions, "cwd">): Promise<TicketSpawnConfig> {
    if (this.failStart) throw new Error("spawn failed");
    this.spawned = { ...options, cwd: this.cwd };
    this.status = "running";
    return new ClaudeDriver().buildTicketSpawnArgs(this.spawned);
  }
  write(): void {}
  onRawData(): () => void {
    return () => {};
  }
}

export const block = (over: Partial<RunJobHandoff> = {}): RunJobHandoff => ({
  to: "orchestrator",
  workItemId: "local_1",
  useWorktreeToImplement: true,
  sentAt: 1,
  descriptionChars: 412,
  hasAcceptanceCriteria: true,
  ...over,
});

export interface JobMsgOptions {
  id?: string;
  kind?: JobKind;
  attempts?: number;
  handoff?: RunJobHandoff;
  ticket?: Partial<RelayRunJobMsg["ticket"]>;
  brief?: string;
}

export function jobMsg(cwd: string, options: JobMsgOptions = {}): RelayRunJobMsg {
  const kind = options.kind ?? "plan";
  const ticket = { id: "t1", title: "Fix login", cwd, useWorktree: false, driverName: "claude", model: null, agentSession: null, ...options.ticket };
  return {
    type: "relay_run_job",
    job: {
      id: options.id ?? "job1",
      ticketId: ticket.id,
      ownerUid: "u1",
      orgId: null,
      kind,
      prompt: null,
      permissionMode: kind === "plan" ? "plan" : "acceptEdits",
      status: "claimed",
      runnerId: "runner-a",
      leaseExpiresAt: null,
      attempts: options.attempts ?? 1,
      maxAttempts: 3,
      error: null,
      createdAt: 1,
      updatedAt: 1,
    },
    ticket,
    briefMarkdown: options.brief ?? HANDOFF_BRIEF,
    systemInstructions: [],
    ...(options.handoff ? { handoff: options.handoff } : {}),
  };
}

export interface DeskRig {
  desk: BoardTicketDesk;
  runner: JobRunner;
  tracker: TicketTracker;
  inbox: OrchestratorInbox;
  sent: CliToRelayMsg[];
  sessions: FakeSession[];
  adopted: [string, string][];
  worktreeAsked: boolean[];
  state: { running: boolean; limit: number; wakeOn: string[]; failStart: boolean; worktreeReady: Promise<void> };
  claims(): CliJobClaimedMsg[];
  /** Events waiting in the inbox that still hold, as the orchestrator would read them. */
  lines(): string[];
  events(): OrchestratorEvent[];
  dispose(): void;
}

/** A real desk, job runner, tracker and inbox; only the agent CLI, the relay socket and the orchestrator session are fake. */
export function deskRig(): DeskRig {
  const state = { running: true, limit: 50, wakeOn: [] as string[], failStart: false, worktreeReady: Promise.resolve() };
  const sent: CliToRelayMsg[] = [];
  const sessions: FakeSession[] = [];
  const adopted: [string, string][] = [];
  const worktreeAsked: boolean[] = [];
  const tracker = new TicketTracker({ filePath: null });
  const inbox = new OrchestratorInbox({
    // Never idle: events stay in the queue for the test to read.
    target: { sessionId: () => ORCH, isIdle: () => false, deliver: async () => false },
    getWakeOn: () => state.wakeOn,
    getDailyLimit: () => state.limit,
    log: new ActivityLog({ filePath: null }),
    statePath: null,
  });
  const find = (id: string) => sessions.find((s) => s.id === id && !s.closed && s.status !== "exited") ?? null;
  const runner = new JobRunner({
    send: (msg) => sent.push(msg),
    resolveCwd: (cwd) => cwd,
    resolveWorktree: async (cwd, _ticketId, useWorktree) => {
      worktreeAsked.push(useWorktree);
      await state.worktreeReady;
      return { effectiveCwd: cwd, worktreePath: null, branchName: null };
    },
    getDriver: (name) => (name === "claude" ? new ClaudeDriver() : undefined),
    createSession: (_driver, cwd, opts) => {
      const session = new FakeSession(`session-${sessions.length + 1}`, cwd, !!opts.forOrchestrator, state.failStart);
      sessions.push(session);
      return session;
    },
    getSession: find,
    closeSession: (id) => {
      const session = find(id);
      if (session) session.closed = true;
    },
    announceSession: () => {},
    tracker,
    bus: new TicketPhaseBus(),
  });
  const desk = new BoardTicketDesk({
    send: (msg) => sent.push(msg),
    runner,
    tracker,
    orchestratorRunning: () => state.running,
    offerEvent: (event) => inbox.push(event),
    adoptSession: (sessionId, title) => adopted.push([sessionId, title]),
  });
  const events = () => inbox.pending().filter((event) => !event.isStale?.());
  return {
    desk,
    runner,
    tracker,
    inbox,
    sent,
    sessions,
    adopted,
    worktreeAsked,
    state,
    claims: () => sent.filter((msg): msg is CliJobClaimedMsg => msg.type === "cli_job_claimed"),
    events,
    lines: () => events().map((event) => renderEventLine(event).replace(/ at=\S+/, "")),
    dispose: () => {
      desk.dropAll();
      inbox.stop();
      runner.dispose();
    },
  };
}
