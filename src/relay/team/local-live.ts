// ---------------------------------------------------------------------------
// This process's live work, for the TUI: the open attention of each local
// session (from AgentSession "attention" events) and the orchestrator's plan
// (the same PlanTracker the relay reporter uses, so the TUI and the web show
// the same steps). Works without a relay connection.
// ---------------------------------------------------------------------------

import { createStore } from "zustand/vanilla";
import type { AttentionAnswer, OrchestratorPlan, SessionAttention } from "../../contracts/live-sessions.js";
import { PlanTracker, type PlanSession } from "../../orchestrator/plan.js";
import type { AttentionListener, AttentionSource } from "../live-work.js";
import type { AnswerResult } from "../../agents/attention/tracker.js";
import { describeAnswer, needsYouKey, type NeedsYouItem } from "./needs-you.js";
import { recordAnswered, setPendingAnswer } from "./team-store.js";

export interface LocalLiveState {
  /** Open attention per local session id (only sessions with something open). */
  attention: Record<string, SessionAttention[]>;
  /** The orchestrator's current plan, when it has started sessions. */
  plan: { sessionId: string; plan: OrchestratorPlan } | null;
}

export const localLiveStore = createStore<LocalLiveState>(() => ({ attention: {}, plan: null }));

export interface LocalLiveDeps {
  listSessions: () => readonly PlanSession[];
  getSession: (sessionId: string) => AttentionSource | null;
  getOrchestratorSessionId: () => string | null;
  /** Subscribe to session list changes; returns the unsubscribe function. */
  subscribeSessions: (listener: () => void) => () => void;
}

/**
 * Start following local sessions. Returns the stop function. Listeners are
 * attached once per session and removed when it leaves the list.
 */
export function startLocalLive(deps: LocalLiveDeps): () => void {
  const attached = new Map<string, { source: AttentionSource; listener: AttentionListener }>();
  const plan = new PlanTracker({
    getOrchestratorSessionId: deps.getOrchestratorSessionId,
    listSessions: deps.listSessions,
    openAttention: (sessionId) => deps.getSession(sessionId)?.openAttention.length ?? 0,
    emit: (sessionId, next) => localLiveStore.setState({ plan: { sessionId, plan: next } }),
  });

  const setAttention = (sessionId: string, list: SessionAttention[]) => {
    localLiveStore.setState((s) => {
      const next = { ...s.attention };
      if (list.length > 0) next[sessionId] = list;
      else delete next[sessionId];
      return { attention: next };
    });
  };

  const sync = () => {
    const sessions = deps.listSessions();
    const ids = new Set(sessions.map((s) => s.id));
    for (const session of sessions) {
      if (attached.has(session.id)) continue;
      const source = deps.getSession(session.id);
      if (!source) continue;
      const listener: AttentionListener = (list) => {
        setAttention(session.id, list);
        plan.update();
      };
      source.on("attention", listener);
      attached.set(session.id, { source, listener });
      setAttention(session.id, source.openAttention);
    }
    for (const [id, entry] of attached) {
      if (ids.has(id)) continue;
      entry.source.removeListener("attention", entry.listener);
      attached.delete(id);
      setAttention(id, []);
    }
    plan.update();
    if (!deps.getOrchestratorSessionId() && localLiveStore.getState().plan) localLiveStore.setState({ plan: null });
  };

  sync();
  const unsubscribe = deps.subscribeSessions(sync);
  return () => {
    unsubscribe();
    for (const entry of attached.values()) entry.source.removeListener("attention", entry.listener);
    attached.clear();
    localLiveStore.setState({ attention: {}, plan: null });
  };
}

/**
 * Answer one of your own sessions' items from the TUI: typed straight into
 * the session, like an answer from the web. Records "answered by you".
 */
export async function answerLocally(
  item: NeedsYouItem,
  answer: AttentionAnswer,
  source: AttentionSource | null,
  now: () => number = Date.now,
): Promise<AnswerResult | { ok: false; error: "session_gone" }> {
  const key = needsYouKey(item.sessionId, item.requestId);
  if (!source) {
    setPendingAnswer(key, { state: "failed", error: "the session ended" });
    return { ok: false, error: "session_gone" };
  }
  setPendingAnswer(key, { state: "sending" });
  let result: AnswerResult;
  try {
    result = await source.answerAttention(item.requestId, answer);
  } catch {
    result = { ok: false, error: "write_failed" };
  }
  if (result.ok) {
    setPendingAnswer(key, null);
    recordAnswered({
      key,
      sessionLabel: item.sessionLabel,
      owner: "you",
      question: item.attention.text,
      answer: describeAnswer(answer),
      by: "you",
      at: now(),
    });
  } else {
    setPendingAnswer(key, { state: "failed", error: LOCAL_ANSWER_ERRORS[result.error] ?? result.error });
  }
  return result;
}

const LOCAL_ANSWER_ERRORS: Record<string, string> = {
  unknown_request: "already answered",
  invalid_answer: "that answer does not fit the question",
  stale: "the prompt is no longer on screen",
  write_failed: "could not type into the session",
};
