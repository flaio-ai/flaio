// ---------------------------------------------------------------------------
// The desk every relay_run_job passes: a ticket assigned to the orchestrator
// is held until the orchestrator starts its session, every other job goes
// straight to the JobRunner. A held ticket is never stuck: after
// BOARD_TICKET_PICKUP_TIMEOUT_MS, or when the orchestrator is gone, its plan
// session is started here.
// ---------------------------------------------------------------------------

import { makeDebugLog } from "../../connectors/debug.js";
import {
  BOARD_TICKET_PICKUP_TIMEOUT_MS,
  type BoardTicketDeclineReason,
  type BoardTicketMode,
  type RunJobHandoff,
} from "../../contracts/board-ticket.js";
import type { JobRunner } from "../../relay/jobs/job-runner.js";
import type { CliToRelayMsg, RelayCancelJobMsg, RelayRunJobMsg } from "../../relay/relay-protocol.js";
import type { TicketTracker } from "../../relay/ticket-tracker.js";
import type { OrchestratorEvent } from "../events.js";
import type { PushResult } from "../inbox.js";
import { assignedEvent, phaseStartedEvent, ticketLabel, withdrawnEvent, type WithdrawalReason } from "./event.js";
import { HeldTickets, type HeldTicket } from "./held.js";
import type { OrchestratorPresence } from "./running.js";
import { declineReasonForPush, intakeStep, isNewPlanStart } from "./intake.js";

const debugLog = makeDebugLog("board-tickets");

export interface BoardTicketDeskDeps {
  send(msg: CliToRelayMsg): void;
  runner: Pick<
    JobRunner,
    "runJob" | "isTicketBusy" | "getActiveSessionId" | "activeJobIds" | "activeJobCount" | "repeatHandoffClaims"
  >;
  tracker: Pick<TicketTracker, "get" | "upsert" | "getRunnerId">;
  orchestratorRunning(): boolean;
  /** Offer an event to the orchestrator's inbox. */
  offerEvent(event: OrchestratorEvent): PushResult;
  /** Show the session under the orchestrator and count it as one it started. */
  adoptSession(sessionId: string, stepTitle: string): void;
  now?: () => number;
}

export interface StartHeldOptions {
  mode: BoardTicketMode;
  /** The orchestrator's own words for the session's first prompt. */
  note?: string;
}

/** The held job as the orchestrator's session runs it. */
export function jobForMode({ msg, handoff }: HeldTicket, mode: BoardTicketMode): RelayRunJobMsg {
  if (mode === "plan") return msg;
  return {
    ...msg,
    job: { ...msg.job, kind: "implement", permissionMode: "acceptEdits" },
    ticket: { ...msg.ticket, useWorktree: handoff.useWorktreeToImplement },
  };
}

export class BoardTicketDesk {
  private readonly held = new HeldTickets();
  /** Tickets whose session is being set up and does not exist yet. */
  private starting: ReadonlySet<string> = new Set();
  private readonly now: () => number;

  constructor(private readonly deps: BoardTicketDeskDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** A relay_run_job arrived. */
  async take(msg: RelayRunJobMsg): Promise<void> {
    const ticketId = msg.ticket.id;
    const next = intakeStep(msg, {
      heldJobId: this.held.jobIdOf(ticketId),
      ticketBusy: this.deps.runner.isTicketBusy(ticketId),
      orchestratorRunning: this.deps.orchestratorRunning(),
    });
    if (next.step === "repeat_claim") return this.claimAccepted(msg);
    this.held.release(ticketId);
    if (next.step === "decline") return this.runDeclined(msg, next.reason);
    if (next.step === "offer") return this.offer(msg, next.handoff);
    return this.runAsToday(msg);
  }

  /** relay_cancel_job for a held ticket. False when the ticket is not held under that job. */
  cancel(msg: RelayCancelJobMsg): boolean {
    if (this.held.jobIdOf(msg.ticketId) !== msg.jobId) return false;
    const ticket = this.held.release(msg.ticketId);
    if (ticket) this.withdraw(ticket.msg, "stopped");
    return true;
  }

  /** The orchestrator starts the session of a held ticket. Rejects when it could not start (the relay was told why). */
  async start(ticketId: string, options: StartHeldOptions): Promise<string> {
    const ticket = this.held.release(ticketId);
    if (!ticket) throw new Error(`ticket ${ticketId} is not waiting`);
    this.starting = new Set([...this.starting, ticketId]);
    const sessionId = await this.deps.runner
      .runJob(jobForMode(ticket, options.mode), {
        handoffReport: { outcome: "started", mode: options.mode },
        parent: this.parentOf(ticket.msg),
        orchestratorNote: options.note,
      })
      .finally(() => this.doneStarting(ticketId));
    if (!sessionId) throw new Error("The ticket's session did not start: it was stopped, or its setup failed and the board shows why");
    return sessionId;
  }

  heldTicket(ticketId: string): HeldTicket | null {
    return this.held.get(ticketId);
  }

  startingCount(): number {
    return this.starting.size;
  }

  /** Held tickets keep their job's lease: they are listed with the running jobs. */
  activeJobIds(): string[] {
    return [...this.deps.runner.activeJobIds(), ...this.held.tickets().map(({ msg }) => msg.job.id)];
  }

  activeJobCount(): number {
    return this.deps.runner.activeJobCount() + this.held.tickets().length;
  }

  /** After a reconnect: a claim sent while the relay was away was lost, and repeating one changes nothing. */
  repeatClaims(): void {
    this.held.tickets().forEach(({ msg }) => this.claimAccepted(msg));
    this.deps.runner.repeatHandoffClaims();
  }

  /**
   * The orchestrator went away for good: nobody will start what is held. Or it
   * runs again: it is told once more, because an event it was given before a
   * crash can be lost with its conversation.
   */
  orchestratorChanged(presence: OrchestratorPresence): void {
    if (presence === "gone") this.held.tickets().forEach(({ msg }) => this.fallBack(msg, "orchestrator_off"));
    if (presence === "running") this.held.tickets().forEach((ticket) => this.offerAgain(ticket));
  }

  /** The relay connection was switched off: the relay sends held tickets again when it is back. */
  dropAll(): void {
    this.held.releaseAll();
  }

  private async offer(msg: RelayRunJobMsg, handoff: RunJobHandoff): Promise<void> {
    const { job, ticket } = msg;
    const declined = this.tellAssigned({ msg, handoff });
    if (declined) return this.runDeclined(msg, declined);
    this.held.hold({ msg, handoff }, BOARD_TICKET_PICKUP_TIMEOUT_MS, () => this.pickupTimedOut(msg));
    debugLog(`board-tickets: holding ${ticket.id} (job ${job.id}) for the orchestrator`);
    this.claimAccepted(msg);
  }

  /** Offer the ticket's event to the orchestrator. Returns why it was not taken, or null. */
  private tellAssigned({ msg, handoff }: HeldTicket): BoardTicketDeclineReason | null {
    const isStale = () => this.held.jobIdOf(msg.ticket.id) !== msg.job.id;
    return declineReasonForPush(this.deps.offerEvent(assignedEvent(msg, handoff, this.now(), isStale)));
  }

  private offerAgain(ticket: HeldTicket): void {
    const declined = this.tellAssigned(ticket);
    if (declined) this.fallBack(ticket.msg, declined);
  }

  private pickupTimedOut(msg: RelayRunJobMsg): void {
    this.fallBack(msg, "orchestrator_timeout");
    this.withdraw(msg, "timeout");
  }

  /** Stop holding a ticket and run its plan session. */
  private fallBack(msg: RelayRunJobMsg, reason: BoardTicketDeclineReason): void {
    this.held.release(msg.ticket.id);
    debugLog(`board-tickets: running the plan session of ${msg.ticket.id} (${reason})`);
    this.runDeclined(msg, reason).catch((err: unknown) =>
      debugLog(`board-tickets: plan session of ${msg.ticket.id} failed: ${String(err)}`),
    );
  }

  private async runDeclined(msg: RelayRunJobMsg, reason: BoardTicketDeclineReason): Promise<void> {
    const ticketId = msg.ticket.id;
    const before = this.deps.runner.getActiveSessionId(ticketId);
    const sessionId = await this.deps.runner.runJob(msg, { handoffReport: { outcome: "declined", reason } });
    if (sessionId && sessionId !== before) this.disown(ticketId);
  }

  private async runAsToday(msg: RelayRunJobMsg): Promise<void> {
    const ticketId = msg.ticket.id;
    if (isNewPlanStart(msg)) this.disown(ticketId);
    if (!this.deps.tracker.get(ticketId)?.orchestratorOwned || !this.deps.orchestratorRunning()) {
      await this.deps.runner.runJob(msg);
      return;
    }
    const before = this.deps.runner.getActiveSessionId(ticketId);
    const sessionId = await this.deps.runner.runJob(msg, { parent: this.parentOf(msg) });
    if (sessionId && sessionId !== before) this.deps.offerEvent(phaseStartedEvent(msg, sessionId, this.now()));
  }

  private parentOf(msg: RelayRunJobMsg): { adopt: (sessionId: string) => void } {
    const { ticket } = msg;
    return {
      adopt: (sessionId) => {
        this.doneStarting(ticket.id);
        this.deps.adoptSession(sessionId, `${ticketLabel(ticket)}: ${ticket.title}`);
        this.deps.tracker.upsert(ticket.id, { orchestratorOwned: true });
      },
    };
  }

  private disown(ticketId: string): void {
    if (this.deps.tracker.get(ticketId)?.orchestratorOwned) this.deps.tracker.upsert(ticketId, { orchestratorOwned: false });
  }

  private doneStarting(ticketId: string): void {
    this.starting = new Set([...this.starting].filter((id) => id !== ticketId));
  }

  private withdraw(msg: RelayRunJobMsg, reason: WithdrawalReason): void {
    const isHeldAgain = () => this.held.get(msg.ticket.id) !== null;
    this.deps.offerEvent(withdrawnEvent(msg, reason, this.now(), isHeldAgain));
  }

  private claimAccepted({ job, ticket }: RelayRunJobMsg): void {
    this.deps.send({
      type: "cli_job_claimed",
      jobId: job.id,
      ticketId: ticket.id,
      runnerId: job.runnerId ?? this.deps.tracker.getRunnerId(),
      sessionId: "",
      handoff: { outcome: "accepted" },
    });
  }
}
