// ---------------------------------------------------------------------------
// Answers the Team view sends through the relay (web_answer_attention): each
// waits for relay_answer_attention_result or times out, and a confirmed one
// is recorded as answered by you. TeamClient owns the socket.
// ---------------------------------------------------------------------------

import type { AttentionAnswer } from "../../contracts/live-sessions.js";
import type { BrowserToRelayMsg } from "../relay-protocol.js";
import { mapWith, mapWithout } from "../readonly-map.js";
import { describeAnswer, needsYouKey, type NeedsYouItem } from "./needs-you.js";
import { answerResultError, boundedText, describeAnswerError } from "./team-messages.js";
import { recordAnswered, setPendingAnswer } from "./team-store.js";

/** How long an answer waits for relay_answer_attention_result. */
export const ANSWER_TIMEOUT_MS = 15_000;
const ID_MAX = 128;

/** An answer sent from here, waiting for the relay's reply (for the "answered" record). */
interface AnswerInFlight {
  item: NeedsYouItem;
  answer: AttentionAnswer;
  timer: ReturnType<typeof setTimeout>;
}

export interface TeamAnswersDeps {
  send: (msg: BrowserToRelayMsg) => void;
  connected: () => boolean;
  now: () => number;
}

export class TeamAnswers {
  private inFlight: ReadonlyMap<string, AnswerInFlight> = new Map();

  constructor(private readonly deps: TeamAnswersDeps) {}

  /** Send an answer; it shows as sending until the relay replies or it times out. */
  send(item: NeedsYouItem, answer: AttentionAnswer): void {
    const key = needsYouKey(item.sessionId, item.requestId);
    if (!this.deps.connected()) {
      setPendingAnswer(key, { state: "failed", error: describeAnswerError("offline") });
      return;
    }
    setPendingAnswer(key, { state: "sending" });
    this.deps.send({ type: "web_answer_attention", sessionId: item.sessionId, requestId: item.requestId, answer });
    const previous = this.inFlight.get(key);
    if (previous) clearTimeout(previous.timer);
    const timer = setTimeout(() => this.timeOut(key), ANSWER_TIMEOUT_MS);
    this.inFlight = mapWith(this.inFlight, key, { item, answer, timer });
  }

  /** relay_answer_attention_result: confirmed (recorded as answered by you) or refused. */
  onResult(msg: Record<string, unknown>): void {
    const sessionId = boundedText(msg.sessionId, ID_MAX);
    const requestId = boundedText(msg.requestId, ID_MAX);
    if (!sessionId || !requestId) return;
    const key = needsYouKey(sessionId, requestId);
    const sent = this.settle(key);
    if (msg.ok !== true) {
      setPendingAnswer(key, { state: "failed", error: describeAnswerError(answerResultError(msg.error)) });
      return;
    }
    setPendingAnswer(key, null);
    if (!sent) return;
    recordAnswered({
      key,
      sessionLabel: sent.item.sessionLabel,
      owner: sent.item.owner,
      question: sent.item.attention.text,
      answer: describeAnswer(sent.answer),
      by: "you",
      at: this.deps.now(),
    });
  }

  /** Forget every answer in flight (the client stopped). */
  clear(): void {
    this.inFlight.forEach((entry) => clearTimeout(entry.timer));
    this.inFlight = new Map();
  }

  private timeOut(key: string): void {
    if (!this.inFlight.has(key)) return;
    this.inFlight = mapWithout(this.inFlight, key);
    setPendingAnswer(key, { state: "failed", error: describeAnswerError("timeout") });
  }

  /** The answer sent for `key`, now settled: its timer stops and it leaves the in-flight list. */
  private settle(key: string): AnswerInFlight | undefined {
    const sent = this.inFlight.get(key);
    if (sent) clearTimeout(sent.timer);
    this.inFlight = mapWithout(this.inFlight, key);
    return sent;
  }
}
