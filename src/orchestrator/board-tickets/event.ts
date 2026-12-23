// ---------------------------------------------------------------------------
// Inbox events about tickets assigned from the board. The orchestrator has
// tools that reach every session, so it gets no ticket text but the title,
// and that only as marked untrusted data.
// ---------------------------------------------------------------------------

import type { BoardTicketEventKind, RunJobHandoff } from "../../contracts/board-ticket.js";
import type { RelayRunJobMsg } from "../../relay/relay-protocol.js";
import type { OrchestratorEvent } from "../events.js";

const TICKET_KEY = /^[A-Z][A-Z0-9]{1,9}-[1-9][0-9]{0,6}$/;

export type WithdrawalReason = "stopped" | "timeout";

/** The ticket's key ("PAY-12"), or null when the ticket has none of that shape. */
export function ticketKeyOf(ticket: RelayRunJobMsg["ticket"]): string | null {
  return ticket.key !== undefined && TICKET_KEY.test(ticket.key) ? ticket.key : null;
}

/** The ticket as a person knows it: its key, else its id. */
export const ticketLabel = (ticket: RelayRunJobMsg["ticket"]): string => ticketKeyOf(ticket) ?? ticket.id;

function ticketEvent(
  kind: BoardTicketEventKind,
  msg: RelayRunJobMsg,
  at: number,
  fields: OrchestratorEvent["fields"],
): OrchestratorEvent & { untrusted: Record<string, string | undefined> } {
  const { ticket } = msg;
  const key = ticketKeyOf(ticket);
  return {
    kind,
    key: `${kind}:${ticket.id}`,
    at,
    fields: { ticket: ticket.id, key, ...fields },
    untrusted: key === null && ticket.key ? { key: ticket.key } : {},
  };
}

export function assignedEvent(msg: RelayRunJobMsg, handoff: RunJobHandoff, at: number, isStale: () => boolean): OrchestratorEvent {
  const event = ticketEvent("work_item_assigned", msg, at, {
    job: msg.job.id,
    description_chars: handoff.descriptionChars,
    has_criteria: handoff.hasAcceptanceCriteria,
  });
  return { ...event, untrusted: { ...event.untrusted, title: msg.ticket.title }, isStale };
}

export function withdrawnEvent(msg: RelayRunJobMsg, reason: WithdrawalReason, at: number, isStale: () => boolean): OrchestratorEvent {
  return { ...ticketEvent("work_item_withdrawn", msg, at, { reason }), isStale };
}

export function phaseStartedEvent(msg: RelayRunJobMsg, session: string, at: number): OrchestratorEvent {
  return ticketEvent("work_item_phase_started", msg, at, { job: msg.job.id, phase: msg.job.kind, session });
}
