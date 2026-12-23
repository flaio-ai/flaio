import { adoptTicketSession } from "../orchestrator/board-tickets/adopt.js";
import { BoardTicketDesk, type BoardTicketDeskDeps } from "../orchestrator/board-tickets/desk.js";
import { boardTicketLink, offerToOrchestrator } from "../orchestrator/board-tickets/link.js";
import { isOrchestratorRunning, watchOrchestratorPresence } from "../orchestrator/board-tickets/running.js";
import { ticketTracker } from "./ticket-tracker.js";

/** The desk of this process's relay client, known to the orchestrator's start_session. Both last as long as the process. */
export function createBoardTicketDesk(deps: Pick<BoardTicketDeskDeps, "send" | "runner">): BoardTicketDesk {
  const desk = new BoardTicketDesk({
    ...deps,
    tracker: ticketTracker,
    orchestratorRunning: isOrchestratorRunning,
    offerEvent: offerToOrchestrator,
    adoptSession: adoptTicketSession,
  });
  boardTicketLink.setState({ desk });
  watchOrchestratorPresence((presence) => desk.orchestratorChanged(presence));
  return desk;
}
