// ---------------------------------------------------------------------------
// Round 3 wiring of the relay client to this process's stores: the live work
// reporter, the dependencies of an answer from the web, and the workspace a
// session is registered with. Kept out of relay-client.ts, which only calls
// these.
// ---------------------------------------------------------------------------

import { registrationWorkspaceId } from "../account/workspace-selection.js";
import { getOrchestratorSessionId } from "../orchestrator/orchestrator-store.js";
import { appStore, getSessionInstance } from "../store/app-store.js";
import { settingsStore } from "../store/settings-store.js";
import { LiveWorkReporter } from "./live-work.js";
import { getCurrentUid } from "./relay-auth.js";
import type { CliToRelayMsg } from "./relay-protocol.js";
import type { WebAnswerDeps } from "./web-answer.js";
import { answerPolicyFor, teamSharingFields, type TeamSharingSettings } from "./team-sharing.js";

/** Attention items, the orchestrator's plan and answers from the web, for the relay client's sessions. */
export function createRelayLiveWork(deps: {
  send: (msg: CliToRelayMsg) => void;
  allowAnswer: (sessionId: string) => boolean;
  log: (line: string) => void;
}): LiveWorkReporter {
  return new LiveWorkReporter({
    send: deps.send,
    getSession: (sessionId) => getSessionInstance(sessionId),
    listSessions: () => appStore.getState().sessions,
    getOrchestratorSessionId,
    shareMode: () => settingsStore.getState().config.relay.defaultShareMode,
    allowAnswer: deps.allowAnswer,
    answerPolicy: () => answerPolicyFor(settingsStore.getState().config.relay, getCurrentUid()),
    log: deps.log,
  });
}

/** What applyWebAnswer needs: the reporter applies the answer, the app store labels the row. */
export function webAnswerDeps(liveWork: LiveWorkReporter): WebAnswerDeps {
  return {
    handleAnswer: (answer) => liveWork.handleAnswer(answer),
    openAttention: (sessionId) => getSessionInstance(sessionId)?.openAttention,
    findSession: (sessionId) => appStore.getState().sessions.find((s) => s.id === sessionId),
    now: Date.now,
  };
}

/** The current workspace (`flaio workspace`), sent with each session; absent for personal. */
export function workspaceClaim(): { workspaceId?: string } {
  const workspaceId = registrationWorkspaceId(settingsStore.getState().config.workspace, getCurrentUid());
  return workspaceId ? { workspaceId } : {};
}

/** What teammates may do with this user's sessions, sent with each session. */
export function teamSharingClaim(): TeamSharingSettings {
  return teamSharingFields(settingsStore.getState().config.relay);
}
