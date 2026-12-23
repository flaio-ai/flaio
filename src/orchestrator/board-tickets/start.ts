// ---------------------------------------------------------------------------
// start_session with a ticketId: the session of a ticket assigned from the
// board. The ticket's job names the directory, agent, model and branch, so
// the orchestrator can choose only the mode and add a note.
// ---------------------------------------------------------------------------

import type { ToolInput } from "../../mcp/tool-registry.js";
import { cleanPrompt } from "../first-prompt.js";
import { OrchestratorRefusal } from "../refusal.js";
import { ticketLabel } from "./event.js";
import type { BoardTicketStarter } from "./link.js";

export type StartSessionCall = ToolInput<"start_session">;

export interface AssignedTicketContext {
  desk: BoardTicketStarter | null;
  /** Throws when the orchestrator already runs as many sessions as it may. */
  requireFreeSlot: () => void;
}

const NOT_WAITING = "no ticket with that id is waiting for you; it was started already or withdrawn";

export async function startAssignedTicket(
  ticketId: string,
  input: StartSessionCall,
  { desk, requireFreeSlot }: AssignedTicketContext,
): Promise<{ result: { sessionId: string }; detail: string }> {
  if (input.driver !== undefined || input.cwd !== undefined || input.model !== undefined) {
    throw new OrchestratorRefusal("the ticket's job names the directory, agent and model; give only ticketId, mode and prompt");
  }
  const held = desk?.heldTicket(ticketId);
  if (!desk || !held) throw new OrchestratorRefusal(NOT_WAITING);
  const note = input.prompt === undefined ? undefined : cleanPrompt(input.prompt);
  requireFreeSlot();
  const mode = input.mode ?? "implement";
  const sessionId = await desk.start(ticketId, { mode, note });
  return { result: { sessionId }, detail: `${sessionId} ticket ${ticketLabel(held.msg.ticket)} (${mode})` };
}
