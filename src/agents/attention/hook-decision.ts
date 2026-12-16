// ---------------------------------------------------------------------------
// Answer -> Claude Code hook reply, for sessions Flaio did not start
// (observed sessions, answered through the flaio daemon).
//
// Managed PTY sessions type answers into the terminal (L2's answer.ts). An
// observed session has no terminal we own, so answers travel back through
// the hook that is waiting:
//   - permission (PermissionRequest): allow / deny decision.
//   - choice (AskUserQuestion, also a PermissionRequest): allow with the
//     tool input plus `answers` keyed by the question text (verified against
//     Claude Code 2.1.340, see the F3 hooks spike).
//   - prompt (a question at Stop): free text for the async rewake waiter.
// Pure: no I/O.
// ---------------------------------------------------------------------------

import type { AttentionAnswer } from "../../contracts/live-sessions.js";

/** How the open item is answered: which hook is waiting. */
export type HookAttentionChannel = "permission" | "choice" | "prompt";

/** What the daemon kept about an open item, besides the SessionAttention itself. */
export interface HookAttentionContext {
  channel: HookAttentionChannel;
  /** tool_input of the PermissionRequest (permission and choice). */
  toolInput?: Record<string, unknown>;
  /** The question text `answers` is keyed by (choice). */
  questionText?: string;
  /** Options offered (choice); an option answer must be one of them. */
  options?: readonly string[];
}

export type PermissionHookDecision =
  | { behavior: "allow"; updatedInput?: Record<string, unknown> }
  | { behavior: "deny"; message: string };

export type HookAnswerPlan =
  | { kind: "permission"; decision: PermissionHookDecision }
  | { kind: "reply"; text: string }
  | { kind: "invalid"; reason: string };

/** Display name used in messages Claude sees ("Denied by George from Flaio"). */
function who(answeredByName: string | null | undefined): string {
  const name = typeof answeredByName === "string" ? answeredByName.replace(/[\r\n]+/g, " ").trim() : "";
  return name ? name.slice(0, 80) : "the user";
}

function denyMessage(answeredByName: string | null | undefined, reason?: string): string {
  const base = `Denied by ${who(answeredByName)} from Flaio`;
  const text = reason?.trim();
  return text ? `${base}: ${text}` : `${base}.`;
}

/**
 * Turn an answer from the web into what the waiting hook must reply. Answers
 * that do not fit the item (an option nobody offered, allow on a free-text
 * question) are `invalid`, and the item stays open.
 */
export function planHookAnswer(
  ctx: HookAttentionContext,
  answer: AttentionAnswer,
  answeredByName?: string | null,
): HookAnswerPlan {
  switch (ctx.channel) {
    case "permission":
      switch (answer.type) {
        case "allow":
          return { kind: "permission", decision: { behavior: "allow" } };
        case "deny":
          return { kind: "permission", decision: { behavior: "deny", message: denyMessage(answeredByName, answer.reason) } };
        case "text":
          // "No, do this instead": Claude reads the message and tries again.
          return { kind: "permission", decision: { behavior: "deny", message: denyMessage(answeredByName, answer.text) } };
        case "option":
          return { kind: "invalid", reason: "A permission prompt takes allow, deny or text." };
      }
      break;
    case "choice": {
      if (answer.type === "deny") {
        return { kind: "permission", decision: { behavior: "deny", message: denyMessage(answeredByName, answer.reason) } };
      }
      if (answer.type === "allow") return { kind: "invalid", reason: "A question needs an option or text." };
      if (!ctx.questionText || !ctx.toolInput) return { kind: "invalid", reason: "The question is no longer known." };
      if (answer.type === "option" && ctx.options && !ctx.options.includes(answer.option)) {
        return { kind: "invalid", reason: "That option was not offered." };
      }
      const value = answer.type === "option" ? answer.option : answer.text;
      const previous = ctx.toolInput.answers;
      const answers =
        previous !== null && typeof previous === "object" && !Array.isArray(previous)
          ? { ...(previous as Record<string, unknown>), [ctx.questionText]: value }
          : { [ctx.questionText]: value };
      return { kind: "permission", decision: { behavior: "allow", updatedInput: { ...ctx.toolInput, answers } } };
    }
    case "prompt":
      if (answer.type === "text") return { kind: "reply", text: answer.text };
      if (answer.type === "option") return { kind: "reply", text: answer.option };
      return { kind: "invalid", reason: "A question needs a reply." };
  }
  return { kind: "invalid", reason: "Unknown attention channel." };
}
