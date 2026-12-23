// ---------------------------------------------------------------------------
// Where the relay client (which receives assigned tickets) and the
// orchestrator (which is told about them and starts them) find each other.
// Either may be missing: the relay can be off, and so can the orchestrator.
// ---------------------------------------------------------------------------

import { createStore } from "zustand/vanilla";
import type { OrchestratorEvent } from "../events.js";
import type { PushResult } from "../inbox.js";
import type { BoardTicketDesk } from "./desk.js";

export type BoardTicketStarter = Pick<BoardTicketDesk, "heldTicket" | "start" | "startingCount">;

interface BoardTicketLink {
  desk: BoardTicketStarter | null;
  offerEvent: ((event: OrchestratorEvent) => PushResult) | null;
}

export const boardTicketLink = createStore<BoardTicketLink>(() => ({ desk: null, offerEvent: null }));

/** Offer an event to the running orchestrator's inbox; "filtered" when there is none. */
export const offerToOrchestrator = (event: OrchestratorEvent): PushResult =>
  boardTicketLink.getState().offerEvent?.(event) ?? "filtered";
