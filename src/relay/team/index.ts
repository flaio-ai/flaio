// ---------------------------------------------------------------------------
// Team view wiring (TUI only): one TeamClient per process, the local live
// tracker, and the answer router (your own sessions are answered locally,
// everyone else's through the relay). Headless modes never start any of it.
// ---------------------------------------------------------------------------

import type { AttentionAnswer } from "../../contracts/live-sessions.js";
import { currentWorkspace } from "../../account/workspace-selection.js";
import { appStore, getSessionInstance } from "../../store/app-store.js";
import { settingsStore } from "../../store/settings-store.js";
import { getOrchestratorSessionId } from "../../orchestrator/orchestrator-store.js";
import { getCurrentUid, getTokenExpiry, refreshAuthTokenDetailed } from "../relay-auth.js";
import { makeDebugLog } from "../../connectors/debug.js";
import { answerLocally, startLocalLive } from "./local-live.js";
import type { NeedsYouItem } from "./needs-you.js";
import type { RemoteScreen, TranscriptLog } from "./remote-view.js";
import { TeamClient } from "./team-client.js";
import type { TeamSession } from "./team-session.js";
import { teamStore } from "./team-store.js";
import { relayEndpoint } from "../endpoints.js";

const debugLog = makeDebugLog("team");

// eslint-disable-next-line functional/no-let -- module singleton: one TeamClient per process, replaced on start/stop
let client: TeamClient | null = null;

async function freshToken(): Promise<string | null> {
  settingsStore.getState().reloadTokens();
  const token = settingsStore.getState().config.relay.authToken ?? null;
  if (!token) return null;
  const exp = getTokenExpiry(token);
  if (exp == null || exp * 1000 - Date.now() >= 30_000) return token;
  const result = await refreshAuthTokenDetailed();
  return result.ok ? result.token : null;
}

function workspace(): { id: string; name: string } | null {
  const ws = currentWorkspace(settingsStore.getState().config.workspace, getCurrentUid());
  return ws ? { id: ws.id, name: ws.name } : null;
}

/** Connect the Team view (relay on and signed in). Safe to call twice. */
export function startTeam(): void {
  const { relay } = settingsStore.getState().config;
  if (!relay.enabled) {
    teamStore.setState({ status: "off", error: "The relay is off (Ctrl+S → Relay)" });
    return;
  }
  if (client) return;
  client = new TeamClient({
    relayUrl: () => relayEndpoint(settingsStore.getState().config.relay.relayUrl),
    getToken: freshToken,
    refreshToken: async () => {
      const result = await refreshAuthTokenDetailed();
      return result.ok ? result.token : null;
    },
    workspace,
    log: (line) => debugLog(line),
  });
  client.start();
}

export function stopTeam(): void {
  client?.stop();
  client = null;
}

/** Follow this process's sessions (attention, plan). Returns the stop function. */
export function startLocalLiveTracking(): () => void {
  return startLocalLive({
    listSessions: () => appStore.getState().sessions,
    getSession: (id) => getSessionInstance(id),
    getOrchestratorSessionId,
    subscribeSessions: (listener) =>
      appStore.subscribe((state, previous) => {
        if (state.sessions !== previous.sessions) listener();
      }),
  });
}

/** Answer an item: locally when the session runs in this process, else through the relay. */
export function answerItem(item: NeedsYouItem, answer: AttentionAnswer): void {
  const local = appStore.getState().sessions.some((s) => s.id === item.sessionId) && item.mine;
  if (local) {
    void answerLocally(item, answer, getSessionInstance(item.sessionId));
    return;
  }
  if (!client) {
    teamStore.setState({ error: "Not connected to the relay" });
    return;
  }
  client.answer(item, answer);
}

export function watchSession(session: TeamSession): { screen: RemoteScreen | null; transcript: TranscriptLog | null } | null {
  return client ? client.startWatch(session) : null;
}

export function endWatch(): void {
  client?.endWatch();
}
