// ---------------------------------------------------------------------------
// An answer from the web (relay_answer_attention) to one of this CLI's
// sessions: LiveWorkReporter applies it; once applied, the TUI's "answered"
// list shows who answered. Kept out of relay-client.ts so it can be tested
// without a socket.
// ---------------------------------------------------------------------------

import type { SessionAttention } from "../contracts/live-sessions.js";
import type { LiveAnswerOutcome } from "./live-work.js";
import type { RelayAnswerAttentionMsg } from "./relay-protocol.js";
import { describeAnswer, localSessionLabel, needsYouKey } from "./team/needs-you.js";
import { recordAnswered, type AnsweredRecord } from "./team/team-store.js";
import { displayText } from "./team/team-display-text.js";

export interface WebAnswerDeps {
  /** Apply the answer (LiveWorkReporter.handleAnswer: never rejects). */
  handleAnswer: (msg: RelayAnswerAttentionMsg) => Promise<LiveAnswerOutcome>;
  /** The session's open items, before the answer is applied. */
  openAttention: (sessionId: string) => readonly SessionAttention[] | undefined;
  /** The local session, for its row label. */
  findSession: (sessionId: string) => { cwd: string; isOrchestrator?: boolean } | undefined;
  now: () => number;
}

/** The "answered" record of an applied web answer to `question`. */
export function webAnsweredRecord(
  msg: RelayAnswerAttentionMsg,
  question: SessionAttention,
  session: { cwd: string; isOrchestrator?: boolean } | undefined,
  at: number,
): AnsweredRecord {
  return {
    key: needsYouKey(msg.sessionId, msg.requestId),
    sessionLabel: session ? localSessionLabel(session) : msg.sessionId,
    owner: "you",
    question: displayText(question.text) ?? "",
    answer: displayText(describeAnswer(msg.answer)) ?? "",
    by: displayText(msg.answeredBy.name) ?? "a teammate",
    at,
  };
}

/** Apply an answer from the web, and show in the TUI who answered. */
export async function applyWebAnswer(msg: RelayAnswerAttentionMsg, deps: WebAnswerDeps): Promise<void> {
  const question = deps.openAttention(msg.sessionId)?.find((a) => a.requestId === msg.requestId);
  const outcome = await deps.handleAnswer(msg);
  if (!outcome.ok || !question) return;
  recordAnswered(webAnsweredRecord(msg, question, deps.findSession(msg.sessionId), deps.now()));
}
