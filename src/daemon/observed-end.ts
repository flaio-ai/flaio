// ---------------------------------------------------------------------------
// Ending an observed session: when it should end (SessionEnd does not fire
// when claude is killed), and releasing everything it holds before it is
// unregistered from the relay.
// ---------------------------------------------------------------------------

import {
  patchSession,
  PIDLESS_IDLE_MS,
  type ObservedEnv,
  type ObservedSession,
  type ObservedSessionsDeps,
  type SessionEndReason,
} from "./observed-session-model.js";
import { endedSession } from "./observed-messages.js";
import { releaseAll, sendAttention } from "./observed-attention.js";
import { releaseContextWaiters } from "./observed-context.js";
import type { ObservedSessionIndex } from "./observed-index.js";
import { readLastTurns } from "./observed-transcript.js";

export interface ObservedEndContext {
  sessions: ObservedSessionIndex;
  env: ObservedEnv;
  deps: Pick<ObservedSessionsDeps, "send" | "now" | "isAlive" | "onSessionEnded">;
}

/** Why a session should end now; null while it is alive. */
export function endReason(ctx: ObservedEndContext, session: ObservedSession): SessionEndReason | null {
  if (session.claudePid > 0) return ctx.deps.isAlive(session.claudePid) ? null : "process_gone";
  return ctx.deps.now() - session.lastEventAt > PIDLESS_IDLE_MS && !session.waiter ? "idle" : null;
}

/** Release every hook the session holds, forward its last turns, then unregister it. */
export function endObservedSession(ctx: ObservedEndContext, session: ObservedSession, reason: SessionEndReason): void {
  if (!ctx.sessions.has(session.sessionId)) return;
  ctx.sessions.remove(session);
  session.transcriptTimer?.cancel();
  patchSession(session, { transcriptTimer: null });
  releaseAll(ctx.env, session);
  releaseContextWaiters(session);

  const endedAt = ctx.deps.now();
  const finish = () => {
    sendAttention(ctx.env, session);
    // SessionEnd is unreliable (not sent on kill): say so explicitly before going away.
    ctx.deps.send({ type: "cli_session_status", sessionId: session.sessionId, status: "ended" });
    ctx.deps.send({ type: "cli_unregister_session", sessionId: session.sessionId });
    ctx.deps.onSessionEnded?.(endedSession(session, endedAt, reason));
  };
  // Forward the last turns before the session goes away.
  void readLastTurns(ctx.env, session).then(finish);
}
