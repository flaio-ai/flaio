// ---------------------------------------------------------------------------
// Live work reporting (round 3): what each session needs from a person
// (cli_session_attention), the orchestrator's plan (cli_orchestrator_plan),
// and answers from the web (relay_answer_attention).
//
// The relay client owns the socket; this module owns the rules: what is sent
// when, and whether an answer from the web is applied. Kept apart from
// relay-client.ts so it can be tested without a socket.
// ---------------------------------------------------------------------------

import type { AttentionResolution, SessionAttention } from "../contracts/live-sessions.js";
import type { AnswerResult } from "../agents/attention/tracker.js";
import { PlanTracker, type PlanSession } from "../orchestrator/plan.js";
import type { CliToRelayMsg, RelayAnswerAttentionMsg, ShareMode } from "./relay-protocol.js";
import { remoteAnswerVerdict, type TeammateAnswerError, type TeammateAnswerPolicy } from "./teammate-answers.js";

/** "attention" event of an AgentSession: the open set, and the items that just left it. */
export type AttentionListener = (list: SessionAttention[], resolved?: AttentionResolution[]) => void;

/** The part of an AgentSession this module uses. */
export interface AttentionSource {
  readonly openAttention: SessionAttention[];
  answerAttention(requestId: string, answer: unknown): Promise<AnswerResult>;
  on(event: "attention", listener: AttentionListener): unknown;
  removeListener(event: "attention", listener: AttentionListener): unknown;
}

export type LiveAnswerOutcome =
  | AnswerResult
  | { ok: false; error: "read_only" | "rate_limited" | "session_gone" | TeammateAnswerError };

export interface LiveWorkDeps {
  send: (msg: CliToRelayMsg) => void;
  getSession: (sessionId: string) => AttentionSource | null;
  listSessions: () => readonly PlanSession[];
  getOrchestratorSessionId: () => string | null;
  /** The CLI's remote share mode: read-only refuses answers like it refuses input. */
  shareMode: () => ShareMode;
  /** Rate limit per session; false drops the answer. */
  allowAnswer: (sessionId: string) => boolean;
  /** Who this CLI is, and what the owner lets teammates answer. */
  answerPolicy: () => TeammateAnswerPolicy;
  log?: (line: string) => void;
  now?: () => number;
}

export class LiveWorkReporter {
  private readonly plan: PlanTracker;

  constructor(private readonly deps: LiveWorkDeps) {
    this.plan = new PlanTracker({
      getOrchestratorSessionId: deps.getOrchestratorSessionId,
      listSessions: deps.listSessions,
      openAttention: (sessionId) => deps.getSession(sessionId)?.openAttention.length ?? 0,
      emit: (sessionId, plan) => deps.send({ type: "cli_orchestrator_plan", sessionId, plan }),
      now: deps.now,
    });
  }

  /**
   * Report a session's attention changes from now on. Returns the detach
   * function (call it when the session is untracked).
   */
  attach(sessionId: string, session: AttentionSource): () => void {
    const onAttention: AttentionListener = (attention, resolved) => {
      this.deps.send({
        type: "cli_session_attention",
        sessionId,
        attention,
        ...(resolved && resolved.length > 0 ? { resolved } : {}),
      });
      // A child waiting on a person shows as a blocked step.
      this.plan.update();
    };
    session.on("attention", onAttention);
    return () => session.removeListener("attention", onAttention);
  }

  /**
   * After cli_register_session (connect, reconnect): the relay starts the
   * session without attention or plan, so send what is open now.
   */
  afterRegister(sessionId: string): void {
    const open = this.deps.getSession(sessionId)?.openAttention ?? [];
    if (open.length > 0) this.deps.send({ type: "cli_session_attention", sessionId, attention: open });
    if (sessionId === this.deps.getOrchestratorSessionId()) this.plan.resend();
  }

  /** Send the session's current open set (it is the source of truth; the relay mirrors it). */
  private resendAttention(sessionId: string, session?: AttentionSource | null): void {
    const source = session ?? this.deps.getSession(sessionId);
    if (!source) return;
    this.deps.send({ type: "cli_session_attention", sessionId, attention: source.openAttention });
  }

  /** Sessions changed (added, removed, status): recompute the plan. */
  sessionsChanged(): void {
    this.plan.update();
  }

  /** Apply an answer from the web. Never throws. */
  async handleAnswer(msg: RelayAnswerAttentionMsg): Promise<LiveAnswerOutcome> {
    const log = this.deps.log ?? (() => {});
    const who = msg.answeredBy.name ?? msg.answeredBy.uid;
    if (this.deps.shareMode() === "read-only") {
      log(`relay: ignoring answer from ${who} for ${msg.sessionId} (read-only mode)`);
      this.resendAttention(msg.sessionId);
      return { ok: false, error: "read_only" };
    }
    if (!this.deps.allowAnswer(msg.sessionId)) {
      log(`relay: rate limited answer for ${msg.sessionId}`);
      this.resendAttention(msg.sessionId);
      return { ok: false, error: "rate_limited" };
    }
    const session = this.deps.getSession(msg.sessionId);
    if (!session) return { ok: false, error: "session_gone" };
    const item = session.openAttention.find((a) => a.requestId === msg.requestId);
    const verdict = remoteAnswerVerdict(msg.answer, msg.answeredBy.uid, item, this.deps.answerPolicy());
    if (!verdict.ok) {
      log(`relay: answer from ${who} for ${msg.requestId} on ${msg.sessionId} refused: ${verdict.error}`);
      this.resendAttention(msg.sessionId, session);
      return verdict;
    }
    try {
      const result = await session.answerAttention(msg.requestId, verdict.answer);
      // The relay drops the item from its copy when it routes an answer. On
      // success the tracker's change event already sent the new set; on a
      // refusal, send the set again so a still-open item reappears.
      if (!result.ok) this.resendAttention(msg.sessionId, session);
      log(
        result.ok
          ? `relay: ${who} answered ${msg.requestId} on ${msg.sessionId} (${msg.answer.type})`
          : `relay: answer from ${who} for ${msg.requestId} on ${msg.sessionId} not applied: ${result.error}`,
      );
      return result;
    } catch (err) {
      this.resendAttention(msg.sessionId, session);
      log(`relay: answer for ${msg.sessionId} failed: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, error: "write_failed" };
    }
  }
}
