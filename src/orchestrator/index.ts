// ---------------------------------------------------------------------------
// The orchestrator: a pinned agent session + a toolset + an event inbox.
//
// startOrchestrator() is called once when the Flaio TUI starts (from
// startConnectors, after the hook server is up). It always registers the tool
// handlers of the orchestrator toolset: its own (./tools.ts) and
// handoff_session (src/handoff), and tells handoff which session is the
// orchestrator, so that session can never be handed off (not from the tool,
// not from the Alt+H dialog). The session, the session monitor and the inbox
// only run when `orchestrator.enabled` is true in the settings. Enabling or
// disabling takes effect the next time Flaio starts.
// ---------------------------------------------------------------------------

import { getDriver } from "../agents/agent-registry.js";
import type { OrchestratorConfig } from "../config/config.js";
import { registerHandoffTool } from "../handoff/mcp-tool.js";
import { setOrchestratorSessionCheck } from "../handoff/runtime.js";
import { ticketTracker } from "../relay/ticket-tracker.js";
import { appStore, getSessionInstance } from "../store/app-store.js";
import { settingsStore } from "../store/settings-store.js";
import { ActivityLog, describeEntry } from "./activity-log.js";
import { boardTicketLink } from "./board-tickets/link.js";
import type { OrchestratorEvent } from "./events.js";
import { OrchestratorInbox, type InboxTarget } from "./inbox.js";
import { getOrchestratorSessionId, orchestratorStore } from "./orchestrator-store.js";
import { SessionMonitor, watchTicketPhases } from "./sources.js";
import { OrchestratorSupervisor } from "./supervisor.js";
import { looksLikePermissionPrompt, registerOrchestratorTools, type OrchestratorToolDeps } from "./tools.js";
import { typeIntoSession } from "./type-text.js";

export { getOrchestratorSessionId, orchestratorStore } from "./orchestrator-store.js";
export { wasStartedByOrchestrator } from "./started-sessions.js";
export type { OrchestratorEvent } from "./events.js";

export interface OrchestratorDeps {
  /** Broadcast to the user's connected chat connectors (ConnectorManager.postNotification). */
  postNotification: (notification: { sessionId: string; type: "response"; message: string; cwd?: string }) => Promise<void>;
  /** Ring the terminal bell (urgent notifications). Default: write BEL to stdout. */
  bell?: () => void;
}

interface Runtime {
  log: ActivityLog;
  inbox: OrchestratorInbox;
  monitor: SessionMonitor;
  supervisor: OrchestratorSupervisor;
  offs: Array<() => void>;
}

let runtime: Runtime | null = null;

function orchestratorConfig(): OrchestratorConfig {
  return settingsStore.getState().config.orchestrator;
}

/** Tool dependencies backed by the real app store. Exported for the integration test. */
export function appToolDeps(
  parts: Pick<OrchestratorToolDeps, "log" | "notify" | "lastActivityAt" | "expectExit"> &
    Partial<Pick<OrchestratorToolDeps, "getConfig" | "getOrchestratorSessionId" | "submitDelayMs">>,
): OrchestratorToolDeps {
  return {
    getConfig: orchestratorConfig,
    getOrchestratorSessionId,
    listSessions: () => appStore.getState().sessions,
    getSession: (sessionId) => getSessionInstance(sessionId),
    createSession: (driverName, cwd) => {
      const store = appStore.getState();
      const previousActive = store.activeSessionId;
      const active = previousActive ? getSessionInstance(previousActive) : null;
      // "orchestrator" is what the session's summary reports as startedBy.
      const session = store.createSession(driverName, cwd, active?.cols, active?.rows, undefined, "orchestrator");
      // The web and the TUI show it under the orchestrator that started it.
      const parentSessionId = getOrchestratorSessionId();
      if (session && parentSessionId) appStore.getState().setSessionMeta(session.id, { parentSessionId });
      // A session the orchestrator starts runs in the background: the user keeps their focus.
      if (session && previousActive) appStore.getState().switchSession(previousActive);
      return session;
    },
    closeSession: (sessionId) => appStore.getState().closeSession(sessionId),
    getDriver,
    getTicketId: (sessionId) => ticketTracker.getTicketForSession(sessionId),
    boardTickets: () => boardTicketLink.getState().desk,
    ...parts,
  };
}

/**
 * The orchestrator session as the inbox sees it. Idle means: waiting for
 * input, not waiting for a permission, and no approval dialog on screen
 * (Enter on such a dialog would answer it).
 */
export function appInboxTarget(): InboxTarget {
  const state = (sessionId: string) => appStore.getState().sessions.find((s) => s.id === sessionId);
  return {
    sessionId: () => (orchestratorStore.getState().phase === "running" ? getOrchestratorSessionId() : null),
    isIdle: () => {
      const sessionId = getOrchestratorSessionId();
      const s = sessionId ? state(sessionId) : undefined;
      const instance = sessionId ? getSessionInstance(sessionId) : null;
      if (!s || !instance) return false;
      if (s.status !== "waiting_input" || s.detailedStatus?.state === "waiting_permission") return false;
      return !looksLikePermissionPrompt(instance.getPlainText(200));
    },
    deliver: async (prompt) => {
      const sessionId = getOrchestratorSessionId();
      const instance = sessionId ? getSessionInstance(sessionId) : null;
      if (!sessionId || !instance) return false;
      const outcome = await typeIntoSession(instance, prompt, {
        submit: true,
        maySubmit: () => {
          const s = state(sessionId);
          return !!s && s.status !== "waiting_permission" && s.detailedStatus?.state !== "waiting_permission";
        },
      });
      return outcome === "submitted";
    },
  };
}

/** Start the orchestrator (once). Never throws. */
export async function startOrchestrator(deps: OrchestratorDeps): Promise<void> {
  if (runtime) return;
  const log = new ActivityLog();
  const inbox = new OrchestratorInbox({
    target: appInboxTarget(),
    getWakeOn: () => orchestratorConfig().wakeOn,
    getDailyLimit: () => orchestratorConfig().dailyWakeLimit,
    log,
  });
  const monitor = new SessionMonitor({
    push: (event) => inbox.push(event),
    getTicketId: (sessionId) => ticketTracker.getTicketForSession(sessionId),
  });
  const supervisor = new OrchestratorSupervisor({ getConfig: orchestratorConfig, log });
  const bell = deps.bell ?? (() => void process.stdout.write("\x07"));

  const offs: Array<() => void> = [];
  offs.push(
    log.onEntry((entry) => {
      orchestratorStore.getState().pushActivity({
        at: entry.at,
        text: describeEntry(entry),
        level: entry.outcome === "refused" ? "refused" : entry.outcome === "error" ? "error" : "info",
      });
    }),
  );
  try {
    offs.push(
      registerOrchestratorTools(
        appToolDeps({
          log,
          lastActivityAt: (sessionId) => monitor.lastActivityAt(sessionId),
          expectExit: (sessionId) => monitor.expectExit(sessionId),
          notify: async ({ message, urgency }) => {
            if (urgency === "high") bell();
            const sessionId = getOrchestratorSessionId() ?? "orchestrator";
            const label = urgency === "high" ? "Orchestrator, urgent" : "Orchestrator";
            await deps.postNotification({ sessionId, type: "response", message: `[${label}] ${message}` });
          },
        }),
      ),
    );
  } catch (err) {
    // Another module already owns one of the tools: the orchestrator cannot work.
    orchestratorStore.setState({ phase: "error", message: err instanceof Error ? err.message : String(err) });
  }
  // Handoff: the orchestrator session itself is never a source, and
  // handoff_session is attached with the other orchestrator tools, before the
  // orchestrator's MCP config is written (which names the tools it is offered).
  offs.push(setOrchestratorSessionCheck((sessionId) => sessionId === getOrchestratorSessionId()));
  try {
    offs.push(registerHandoffTool());
  } catch {
    // Already attached by an embedder: the tool works either way.
  }
  runtime = { log, inbox, monitor, supervisor, offs };

  if (!orchestratorConfig().enabled) return;
  monitor.start();
  boardTicketLink.setState({ offerEvent: (event) => inbox.push(event) });
  offs.push(
    watchTicketPhases((event) => inbox.push(event), {
      getSessionForTicket: (ticketId) => ticketTracker.getSessionForTicket(ticketId),
    }),
  );
  await supervisor.start();
}

/** Stop the orchestrator session and detach everything (Flaio is shutting down). */
export function stopOrchestrator(): void {
  const r = runtime;
  if (!r) return;
  runtime = null;
  boardTicketLink.setState({ offerEvent: null });
  r.supervisor.stop();
  r.monitor.stop();
  r.inbox.stop();
  for (const off of r.offs) off();
}

/**
 * Push an event into the orchestrator inbox. The entry point for event
 * sources added by later slices (schedule ticks, platform events). Returns
 * false when the orchestrator is not running.
 */
export function pushOrchestratorEvent(event: OrchestratorEvent): boolean {
  if (!runtime) return false;
  return runtime.inbox.push(event) === "queued";
}
