// ---------------------------------------------------------------------------
// The attention set of an observed session: what it needs from a person, the
// hooks waiting for an answer, and how web answers reach them. Changes go
// through patchSession; every change is sent to the relay as
// cli_session_attention.
// ---------------------------------------------------------------------------

import { LIVE_SESSION_LIMITS, sanitizeAttentionAnswer, type AttentionResolutionReason } from "../contracts/live-sessions.js";
import { planHookAnswer } from "../agents/attention/hook-decision.js";
import type { RelayToCliMsg } from "../relay/relay-protocol.js";
import { payloadRecord, payloadString, type HookPayload } from "./protocol.js";
import type { HookConnection } from "./socket-server.js";
import { patchSession, stableKey, type ObservedEnv, type ObservedSession, type OpenItem } from "./observed-session-model.js";
import { attentionMessage } from "./observed-messages.js";
import { appendResolution, mapWith, mapWithout, matchingPermissionIds } from "./observed-values.js";
import { remoteAnswerVerdict } from "../relay/teammate-answers.js";

export type AnswerMsg = Extract<RelayToCliMsg, { type: "relay_answer_attention" }>;

/** Tell a waiting permission hook to leave the prompt to Claude's own dialog. */
function releaseToLocal(conn: HookConnection | null, requestId: string): void {
  conn?.reply({ v: 1, type: "permission_decision", requestId, behavior: "local" });
}

export function sendAttention(env: ObservedEnv, session: ObservedSession): void {
  const msg = attentionMessage(session);
  patchSession(session, { resolved: [] });
  env.send(msg);
}

export function resolveItem(env: ObservedEnv, session: ObservedSession, requestId: string, reason: AttentionResolutionReason): void {
  const entry = { requestId, reason, at: env.now() };
  // Bounded like the relay's sanitiser.
  patchSession(session, { resolved: appendResolution(session.resolved, entry, LIVE_SESSION_LIMITS.attentionPerSession * 2) });
}

/** Keep the set within the relay's cap: drop the oldest first. */
function makeRoomForItem(env: ObservedEnv, session: ObservedSession): void {
  if (session.items.size < LIVE_SESSION_LIMITS.attentionPerSession) return;
  const oldest = session.items.keys().next().value;
  if (oldest === undefined) return;
  const dropped = session.items.get(oldest);
  patchSession(session, { items: mapWithout(session.items, oldest) });
  resolveItem(env, session, oldest, "superseded");
  releaseToLocal(dropped?.conn ?? null, oldest);
  makeRoomForItem(env, session);
}

export function addItem(env: ObservedEnv, session: ObservedSession, item: OpenItem): void {
  makeRoomForItem(env, session);
  patchSession(session, { items: mapWith(session.items, item.attention.requestId, item) });
  sendAttention(env, session);
}

/** Remove items; waiting permission hooks are told to leave it to the local dialog. */
export function clearItems(
  env: ObservedEnv,
  session: ObservedSession,
  which: (item: OpenItem) => boolean,
  reason: AttentionResolutionReason,
): void {
  const cleared = [...session.items].filter(([, item]) => which(item));
  if (cleared.length === 0) return;
  patchSession(session, { items: mapWithout(session.items, ...cleared.map(([id]) => id)) });
  cleared.forEach(([id, item]) => {
    resolveItem(env, session, id, reason);
    releaseToLocal(item.conn, id);
  });
  sendAttention(env, session);
}

/** The permission hook went away (timed out, or Claude moved on): its item is no longer answerable. */
export function dropItemOfClosedHook(env: ObservedEnv, session: ObservedSession, requestId: string, conn: HookConnection): void {
  const item = session.items.get(requestId);
  if (!item || item.conn !== conn) return;
  patchSession(session, { items: mapWithout(session.items, requestId) });
  resolveItem(env, session, requestId, "answered_local");
  sendAttention(env, session);
}

/** The tool call ran or was denied locally: its permission prompt is settled. */
export function clearMatchingPermission(env: ObservedEnv, session: ObservedSession, payload: HookPayload): void {
  const ids = matchingPermissionIds(
    session.items.values(),
    payloadString(payload, "tool_name"),
    stableKey(payloadRecord(payload, "tool_input") ?? {}),
  );
  clearItems(env, session, (i) => ids.has(i.attention.requestId), "answered_local");
}

/** Release the async-rewake waiter (if any) and its prompt question. */
export function cancelWaiter(env: ObservedEnv, session: ObservedSession, reason: AttentionResolutionReason): void {
  const waiter = session.waiter;
  patchSession(session, { waiter: null });
  clearItems(env, session, (i) => i.ctx.channel === "prompt", reason);
  waiter?.reply({ v: 1, type: "cancel" });
}

/** The session ends: every open item and the waiter are released, without sending the set. */
export function releaseAll(env: ObservedEnv, session: ObservedSession): void {
  const open = [...session.items];
  // Empty the set before releasing hooks: their close listeners must find nothing to resolve.
  patchSession(session, { items: new Map() });
  open.forEach(([id, item]) => {
    resolveItem(env, session, id, "session_ended");
    releaseToLocal(item.conn, id);
  });
  const waiter = session.waiter;
  patchSession(session, { waiter: null });
  waiter?.reply({ v: 1, type: "cancel" });
}

/** A permission or choice answer goes to the waiting PermissionRequest hook. */
function answerPermission(
  env: ObservedEnv,
  session: ObservedSession,
  item: OpenItem,
  requestId: string,
  decision: Extract<ReturnType<typeof planHookAnswer>, { kind: "permission" }>["decision"],
): void {
  patchSession(session, { items: mapWithout(session.items, requestId) });
  if (!item.conn || item.conn.closed) {
    // The local dialog won the race.
    resolveItem(env, session, requestId, "answered_local");
    return;
  }
  resolveItem(env, session, requestId, "answered_remote");
  item.conn.reply({ v: 1, type: "permission_decision", requestId, ...decision });
}

/** A prompt reply goes to the async-rewake waiter. */
function answerPrompt(env: ObservedEnv, session: ObservedSession, msg: AnswerMsg, text: string): void {
  const waiter = session.waiter;
  patchSession(session, { items: mapWithout(session.items, msg.requestId) });
  if (!waiter || waiter.closed) {
    env.log(`reply for ${msg.sessionId} dropped: the session is not waiting`);
    resolveItem(env, session, msg.requestId, "answered_local");
    return;
  }
  patchSession(session, { waiter: null });
  resolveItem(env, session, msg.requestId, "answered_remote");
  waiter.reply({ v: 1, type: "reply", text });
}

/** Apply a web answer to its open item; a rejected answer leaves the item open. */
export function applyAnswer(env: ObservedEnv, session: ObservedSession, msg: AnswerMsg): void {
  const item = session.items.get(msg.requestId);
  if (!item) {
    env.log(`answer for unknown attention ${msg.sessionId}/${msg.requestId}`);
    return;
  }
  const answer = sanitizeAttentionAnswer(msg.answer, item.ctx.channel === "choice" ? item.ctx.options : undefined);
  if (!answer) {
    env.log(`answer rejected for ${msg.requestId}: does not match the prompt`);
    return;
  }
  const verdict = remoteAnswerVerdict(answer, msg.answeredBy.uid, item.attention, env.answerPolicy());
  if (!verdict.ok) {
    env.log(`answer rejected for ${msg.requestId}: ${verdict.error}`);
    return;
  }
  const plan = planHookAnswer(item.ctx, verdict.answer, msg.answeredBy.name);
  if (plan.kind === "invalid") {
    env.log(`answer rejected for ${msg.requestId}: ${plan.reason}`);
    return;
  }
  if (plan.kind === "permission") {
    answerPermission(env, session, item, msg.requestId, plan.decision);
    return;
  }
  answerPrompt(env, session, msg, plan.text);
}
