// ---------------------------------------------------------------------------
// Handoff bound to the running Flaio CLI: the app store, the driver registry,
// the ticket tracker and the ticket workspace.
// ---------------------------------------------------------------------------

import { getDriver } from "../agents/agent-registry.js";
import { sessionMetadataStore } from "../agents/session-metadata.js";
import { ticketTracker } from "../relay/ticket-tracker.js";
import { appStore, getSessionInstance } from "../store/app-store.js";
import { getOrchestratorSessionId } from "../orchestrator/orchestrator-store.js";
import { appendProgress } from "../workspace/ticket-workspace.js";
import {
  preflightHandoff,
  runHandoff,
  type HandoffDeps,
  type HandoffOptions,
  type HandoffPreflight,
  type HandoffResult,
  type StartHandoffSession,
} from "./handoff.js";

// The orchestrator session is owned by src/orchestrator, which tells handoff
// how to recognise it when it starts (startOrchestrator). Until it does, no
// session counts as the orchestrator here (the handoff_session tool still
// refuses to hand off its own caller).
let orchestratorCheck: (sessionId: string) => boolean = () => false;

/** Tell handoff which session is the orchestrator (it is never handed off). Returns a function that restores the previous check. */
export function setOrchestratorSessionCheck(check: (sessionId: string) => boolean): () => void {
  const previous = orchestratorCheck;
  orchestratorCheck = check;
  return () => {
    if (orchestratorCheck === check) orchestratorCheck = previous;
  };
}

async function startSession(request: StartHandoffSession): Promise<string> {
  const store = appStore.getState();
  const previousActive = store.activeSessionId;
  const session = store.createSession(request.driverName, request.cwd, request.cols, request.rows, undefined, request.startedBy ?? "user");
  if (!session) throw new Error("driver not found");
  try {
    if (request.spawn.kind === "system_prompt") await session.startTicket(request.spawn.options);
    else await session.start(request.spawn.options);
  } catch (err) {
    // Do not leave a dead tab behind.
    appStore.getState().closeSession(session.id);
    if (previousActive) appStore.getState().switchSession(previousActive);
    throw err;
  }
  // A handoff the orchestrator asked for belongs under the orchestrator.
  const parentSessionId = request.startedBy === "orchestrator" ? getOrchestratorSessionId() : null;
  appStore.getState().setSessionMeta(session.id, { interactive: true, ...(parentSessionId ? { parentSessionId } : {}) });
  if (!request.focus && previousActive) appStore.getState().switchSession(previousActive);
  return session.id;
}

export function defaultHandoffDeps(): HandoffDeps {
  return {
    getSession: (id) => getSessionInstance(id),
    getStatus: (id) => appStore.getState().sessions.find((s) => s.id === id)?.status ?? null,
    getModel: (id) =>
      sessionMetadataStore.get(id)?.modelId ?? appStore.getState().sessions.find((s) => s.id === id)?.modelId ?? null,
    getDriver,
    isOrchestratorSession: (id) => {
      try {
        return orchestratorCheck(id);
      } catch {
        return false;
      }
    },
    getTicketWorktree: (id) => {
      const ticketId = ticketTracker.getTicketForSession(id);
      if (!ticketId) return null;
      return ticketTracker.getWorktreeInfo(ticketId)?.worktreePath ?? getSessionInstance(id)?.cwd ?? null;
    },
    appendTicketProgress: (worktreePath, markdown) => appendProgress(worktreePath, markdown),
    startSession,
    stopSession: (id) => appStore.getState().closeSession(id),
  };
}

export interface HandoffSessionOptions extends Omit<HandoffOptions, "model"> {
  deps?: HandoffDeps;
}

/**
 * Hand the task of a session to a new session of another agent, in the same
 * working directory. Rejects with HandoffError when a guard rail refuses.
 */
export function handoffSession(
  sourceSessionId: string,
  driver: string,
  model?: string | null,
  options: HandoffSessionOptions = {},
): Promise<HandoffResult> {
  const { deps, ...rest } = options;
  return runHandoff(deps ?? defaultHandoffDeps(), sourceSessionId, driver, { ...rest, model: model ?? null });
}

/** Guard rails and the shared-tree warning for the dialog, before the user confirms. */
export function preflightHandoffSession(sourceSessionId: string, deps: HandoffDeps = defaultHandoffDeps()): Promise<HandoffPreflight> {
  return preflightHandoff(deps, sourceSessionId);
}
