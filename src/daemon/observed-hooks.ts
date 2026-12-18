// ---------------------------------------------------------------------------
// What a Claude hook does to an observed session once the registry has found
// or created it: the status, the attention items it opens or settles, and the
// async-rewake waiter of a Stop.
// ---------------------------------------------------------------------------

import { randomUUID } from "node:crypto";
import { extractFromClaudeHook, ASK_USER_QUESTION_TOOL } from "../agents/attention/extract.js";
import type { HookAttentionContext } from "../agents/attention/hook-decision.js";
import { normalizeHookEvent } from "../agents/sideband/sideband-receiver.js";
import { resolveFromClaudeHook } from "../agents/sideband/status-resolver.js";
import { payloadRecord, payloadString, type HookPayload } from "./protocol.js";
import type { HookConnection } from "./socket-server.js";
import { patchSession, stableKey, type ObservedEnv, type ObservedSession } from "./observed-session-model.js";
import { statusMessage } from "./observed-messages.js";
import {
  addItem,
  cancelWaiter,
  clearItems,
  clearMatchingPermission,
  dropItemOfClosedHook,
} from "./observed-attention.js";
import { scheduleTranscript } from "./observed-transcript.js";
import { firstQuestionText, sameStatus } from "./observed-values.js";

export function sendStatus(env: ObservedEnv, session: ObservedSession): void {
  const msg = statusMessage(session);
  if (msg) env.send(msg);
}

/** Record the status a hook implies; send it when it changed. */
export function updateStatus(env: ObservedEnv, session: ObservedSession, hook: string, payload: HookPayload): void {
  const resolved = resolveFromClaudeHook(normalizeHookEvent({ ...payload, hook }));
  if (!resolved) return;
  const prev = session.status;
  patchSession(session, { status: resolved });
  if (sameStatus(prev, resolved)) return;
  sendStatus(env, session);
}

/** What a hook event says about the open attention items. */
export function settleAttention(env: ObservedEnv, session: ObservedSession, hook: string, payload: HookPayload): void {
  switch (hook) {
    case "UserPromptSubmit":
      // The local user typed (or a relayed reply woke the session): nothing is pending any more.
      clearItems(env, session, () => true, "answered_local");
      cancelWaiter(env, session, "answered_local");
      return;
    case "PostToolUse":
    case "PostToolUseFailure":
    case "PermissionDenied":
      clearMatchingPermission(env, session, payload);
      return;
    case "Stop":
    case "StopFailure":
      // The turn is over: no tool call can still be waiting for permission.
      clearItems(env, session, (i) => i.ctx.channel !== "prompt", "answered_local");
      return;
    default:
      return;
  }
}

/**
 * A PermissionRequest the web can answer: open its item and keep the hook
 * waiting. Anything that opens no item goes to the local dialog at once.
 */
export function openPermissionRequest(
  env: ObservedEnv,
  session: ObservedSession,
  requestId: string,
  payload: HookPayload,
  conn: HookConnection,
): void {
  const toolName = payloadString(payload, "tool_name") ?? undefined;
  const toolInput = payloadRecord(payload, "tool_input") ?? {};
  updateStatus(env, session, "PermissionRequest", payload);
  const signal = extractFromClaudeHook(normalizeHookEvent({ ...payload, hook: "PermissionRequest" }), {
    now: env.now(),
    newId: () => requestId,
  });
  if (signal.op !== "open" && signal.op !== "open_if_none") {
    conn.reply({ v: 1, type: "permission_decision", requestId, behavior: "local" });
    return;
  }
  const ctx: HookAttentionContext =
    toolName === ASK_USER_QUESTION_TOOL
      ? { channel: "choice", toolInput, questionText: firstQuestionText(toolInput), options: signal.item.attention.options }
      : { channel: signal.item.channel, toolInput };
  addItem(env, session, { attention: signal.item.attention, ctx, conn, toolName, toolInputKey: stableKey(toolInput) });
  // The hook timed out or Claude moved on: the item is no longer answerable.
  conn.onClose(() => dropItemOfClosedHook(env, session, requestId, conn));
}

/**
 * Stop with an async-rewake waiter: one waiter per session (a newer Stop
 * replaces the older one and its question); a question in the last message
 * opens a prompt item.
 */
export function waitForReply(env: ObservedEnv, session: ObservedSession, payload: HookPayload, conn: HookConnection): void {
  cancelWaiter(env, session, "superseded");
  patchSession(session, { waiter: conn });
  conn.onClose(() => {
    if (session.waiter !== conn) return;
    patchSession(session, { waiter: null });
    clearItems(env, session, (i) => i.ctx.channel === "prompt", "answered_local");
  });
  const signal = extractFromClaudeHook(normalizeHookEvent({ ...payload, hook: "Stop" }), {
    now: env.now(),
    newId: () => randomUUID(),
  });
  if (signal.op === "open") {
    addItem(env, session, { attention: signal.item.attention, ctx: { channel: "prompt" }, conn: null });
  }
  scheduleTranscript(env, session);
}
