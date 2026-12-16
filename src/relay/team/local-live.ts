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
import { mapWith, mapWithout } from "../readonly-map.js";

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

/** The open attention per session with `sessionId` set to `list`, or removed when it is empty. */
export function withSessionAttention(
  attention: Readonly<Record<string, SessionAttention[]>>,
  sessionId: string,
  list: SessionAttention[],
): Record<string, SessionAttention[]> {
  const others = Object.fromEntries(Object.entries(attention).filter(([id]) => id !== sessionId));
  return list.length > 0 ? { ...others, [sessionId]: list } : others;
}

interface Attachment {
  source: AttentionSource;
  listener: AttentionListener;
}

/** The attention listeners startLocalLive keeps on local sessions (edge state: it owns the listeners). */
class AttentionAttachments {
  private attached: ReadonlyMap<string, Attachment> = new Map();

  has(sessionId: string): boolean {
    return this.attached.has(sessionId);
  }

  attach(sessionId: string, source: AttentionSource, listener: AttentionListener): void {
    source.on("attention", listener);
    this.attached = mapWith(this.attached, sessionId, { source, listener });
  }

  /** Detach the sessions that are not in `liveIds`; returns their ids. */
  detachMissing(liveIds: ReadonlySet<string>): string[] {
    const gone = [...this.attached.keys()].filter((id) => !liveIds.has(id));
    gone.forEach((id) => this.detach(id));
    return gone;
  }

  detachAll(): void {
    [...this.attached.keys()].forEach((id) => this.detach(id));
  }

  private detach(sessionId: string): void {
    const entry = this.attached.get(sessionId);
    entry?.source.removeListener("attention", entry.listener);
    this.attached = mapWithout(this.attached, sessionId);
  }
}

/**
 * Start following local sessions. Returns the stop function. Listeners are
 * attached once per session and removed when it leaves the list.
 */
export function startLocalLive(deps: LocalLiveDeps): () => void {
  const attachments = new AttentionAttachments();
  const plan = new PlanTracker({
    getOrchestratorSessionId: deps.getOrchestratorSessionId,
    listSessions: deps.listSessions,
    openAttention: (sessionId) => deps.getSession(sessionId)?.openAttention.length ?? 0,
    emit: (sessionId, next) => localLiveStore.setState({ plan: { sessionId, plan: next } }),
  });

  const setAttention = (sessionId: string, list: SessionAttention[]) => {
    localLiveStore.setState((s) => ({ attention: withSessionAttention(s.attention, sessionId, list) }));
  };

  const follow = (sessionId: string) => {
    if (attachments.has(sessionId)) return;
    const source = deps.getSession(sessionId);
    if (!source) return;
    attachments.attach(sessionId, source, (list) => {
      setAttention(sessionId, list);
      plan.update();
    });
    setAttention(sessionId, source.openAttention);
  };

  const sync = () => {
    const sessions = deps.listSessions();
    sessions.forEach((session) => follow(session.id));
    attachments.detachMissing(new Set(sessions.map((s) => s.id))).forEach((id) => setAttention(id, []));
    plan.update();
    if (!deps.getOrchestratorSessionId() && localLiveStore.getState().plan) localLiveStore.setState({ plan: null });
  };

  sync();
  const unsubscribe = deps.subscribeSessions(sync);
  return () => {
    unsubscribe();
    attachments.detachAll();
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
  const result = await Promise.resolve()
    .then(() => source.answerAttention(item.requestId, answer))
    .catch((): AnswerResult => ({ ok: false, error: "write_failed" }));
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
