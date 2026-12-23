// ---------------------------------------------------------------------------
// What to do with a relay_run_job: run it as today, hold it for the
// orchestrator, or run it as the plan session it is and say why. Pure.
// ---------------------------------------------------------------------------

import type { BoardTicketDeclineReason, RunJobHandoff } from "../../contracts/board-ticket.js";
import type { RelayRunJobMsg } from "../../relay/relay-protocol.js";
import type { PushResult } from "../inbox.js";

export interface IntakeState {
  /** Job id the ticket is held under, or null. */
  heldJobId: string | null;
  /** An earlier session of the ticket is setting up or still attached. */
  ticketBusy: boolean;
  orchestratorRunning: boolean;
}

export type IntakeStep =
  | { step: "run_as_today" }
  | { step: "repeat_claim" }
  | { step: "decline"; reason: BoardTicketDeclineReason }
  | { step: "offer"; handoff: RunJobHandoff };

export function intakeStep(msg: RelayRunJobMsg, state: IntakeState): IntakeStep {
  if (!msg.handoff || msg.job.kind !== "plan") return { step: "run_as_today" };
  if (state.heldJobId === msg.job.id) return { step: "repeat_claim" };
  if (state.ticketBusy) return { step: "decline", reason: "session_exists" };
  if (!state.orchestratorRunning) return { step: "decline", reason: "orchestrator_off" };
  return { step: "offer", handoff: msg.handoff };
}

/** Why a ticket the inbox did not queue is declined; null when it was queued. */
export function declineReasonForPush(result: PushResult): BoardTicketDeclineReason | null {
  if (result === "queued") return null;
  return result === "refused" ? "orchestrator_busy" : "orchestrator_off";
}

/** A plan job sent for the first time without a block is a new start by the user, not the next phase of an owned ticket. */
export const isNewPlanStart = ({ job }: RelayRunJobMsg): boolean => job.kind === "plan" && job.attempts <= 1;
