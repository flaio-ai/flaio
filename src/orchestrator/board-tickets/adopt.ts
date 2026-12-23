import { appStore } from "../../store/app-store.js";
import { getOrchestratorSessionId } from "../orchestrator-store.js";
import { recordPlanStepTitle } from "../plan.js";
import { markStartedByOrchestrator } from "../started-sessions.js";

/** Make a ticket's session a child of the orchestrator: its plan step, its parent, and one of the sessions it started. */
export function adoptTicketSession(sessionId: string, stepTitle: string): void {
  markStartedByOrchestrator(sessionId);
  recordPlanStepTitle(sessionId, stepTitle);
  const parentSessionId = getOrchestratorSessionId();
  if (parentSessionId) appStore.getState().setSessionMeta(sessionId, { parentSessionId });
}
