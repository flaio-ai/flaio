import { appStore } from "../../store/app-store.js";
import type { AgentSession } from "../../agents/agent-session.js";

export interface JobSessionOptions {
  /** Print-mode runs keep minimal scrollback: their raw output is captured separately. */
  print: boolean;
  /** The orchestrator started it: it runs in the background and the user keeps their focus. */
  forOrchestrator?: boolean;
}

/** Create (but do not start) the session of a job. */
export function createJobSession(driverName: string, cwd: string, { print, forOrchestrator }: JobSessionOptions): AgentSession | null {
  const { activeSessionId, createSession } = appStore.getState();
  const session = createSession(driverName, cwd, undefined, undefined, print ? 1 : undefined, forOrchestrator ? "orchestrator" : "job");
  if (session && forOrchestrator && activeSessionId) appStore.getState().switchSession(activeSessionId);
  return session;
}
