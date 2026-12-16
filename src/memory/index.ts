// ---------------------------------------------------------------------------
// Team memory (stream E): the instance of this process and its startup wiring.
// See ./team-memory.ts (relay messages, tools) and ./session-spawn.ts (plain
// sessions). relay-client.ts dispatches the three relay messages to
// `teamMemory` and hands it its send function.
// ---------------------------------------------------------------------------

import { setSessionSpawnExtender } from "../agents/agent-session.js";
import { getSessionOrgSettings, relayStore } from "../relay/relay-store.js";
import { ticketTracker } from "../relay/ticket-tracker.js";
import { appStore } from "../store/app-store.js";
import { settingsStore } from "../store/settings-store.js";
import { registerMemoryToolHandlers } from "./memory-tools.js";
import { createMemorySpawnExtender, forgetMemoryDelivery } from "./session-spawn.js";
import { TeamMemory } from "./team-memory.js";
import { contextTracker } from "./context-tracker.js";

/** config `memory.enabled` (default true; a settings object from before the key existed counts as on). */
export function isTeamMemoryEnabled(): boolean {
  return settingsStore.getState().config.memory?.enabled !== false;
}

function isRelayConnected(): boolean {
  return relayStore.getState().connectionStatus === "connected";
}

export const teamMemory = new TeamMemory({
  isEnabled: isTeamMemoryEnabled,
  isRelayConnected,
  getSessionCwd: (sessionId) => appStore.getState().sessions.find((s) => s.id === sessionId)?.cwd,
  getDetectedRepo: (sessionId) => getSessionOrgSettings(sessionId)?.repoFullName,
  tracker: contextTracker,
});

let stop: (() => void) | null = null;

/**
 * Call once when the Flaio CLI starts: registers the tool handlers, adds team
 * memory to plain sessions, and keeps the store in step with sessions closing,
 * the relay disconnecting, logout and the memory setting. Returns a function
 * that undoes all of it.
 */
export function initTeamMemory(): () => void {
  if (stop) return stop;

  const detachTools = registerMemoryToolHandlers(teamMemory, {
    getSessionForTicket: (ticketId) => ticketTracker.getSessionForTicket(ticketId),
    isEnabled: isTeamMemoryEnabled,
  });
  setSessionSpawnExtender(
    createMemorySpawnExtender({ store: teamMemory.store, isEnabled: isTeamMemoryEnabled, isRelayConnected, tracker: contextTracker }),
  );

  const unsubSessions = appStore.subscribe((state, prev) => {
    if (state.sessions === prev.sessions) return;
    const live = new Set(state.sessions.map((s) => s.id));
    for (const s of prev.sessions) {
      if (live.has(s.id)) continue;
      teamMemory.sessionClosed(s.id);
      forgetMemoryDelivery(s.id);
    }
  });
  const unsubRelay = relayStore.subscribe((state, prev) => {
    if (prev.connectionStatus === "connected" && state.connectionStatus !== "connected") teamMemory.relayDisconnected();
    if (prev.connectionStatus !== "connected" && state.connectionStatus === "connected") teamMemory.relayConnected();
    if (prev.isLoggedIn && !state.isLoggedIn) teamMemory.forgetAll();
  });
  let wasEnabled = isTeamMemoryEnabled();
  const unsubSettings = settingsStore.subscribe(() => {
    const enabled = isTeamMemoryEnabled();
    if (wasEnabled && !enabled) teamMemory.forgetAll();
    wasEnabled = enabled;
  });

  stop = () => {
    stop = null;
    detachTools();
    setSessionSpawnExtender(null);
    unsubSessions();
    unsubRelay();
    unsubSettings();
    teamMemory.dispose();
  };
  return stop;
}

export { TeamMemory, MEMORY_REQUEST_TIMEOUT_MS } from "./team-memory.js";
export { TeamMemoryStore, searchEntries } from "./memory-store.js";
export { buildMemoryPrompt } from "./memory-prompt.js";
export { getMemoryDelivery, type MemoryDelivery } from "./session-spawn.js";
export { contextTracker, contextCounts, type SessionContextView, type ContextNote } from "./context-tracker.js";
