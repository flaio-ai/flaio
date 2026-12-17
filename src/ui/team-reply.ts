// The Team view's text reply: what each key does to the reply being typed.
// Pure: the component applies the result and sends the answer.

import type { Key } from "ink";
import { LIVE_SESSION_LIMITS } from "../contracts/live-sessions.js";
import type { NeedsYouItem } from "../relay/team/needs-you.js";

export type ReplyMode = { kind: "reply"; item: NeedsYouItem; text: string };
export type TeamViewMode = { kind: "list" } | ReplyMode;

export const LIST_MODE: TeamViewMode = { kind: "list" };

export interface ReplyKeyResult {
  /** The mode after the key (the same object when the key changes nothing). */
  next: TeamViewMode;
  /** Text to send as the answer, when the key sends it. */
  send: string | null;
}

type ReplyKey = Pick<Key, "escape" | "return" | "backspace" | "delete" | "ctrl" | "meta">;

/** Typed text with line breaks as spaces, appended only while the reply stays within the text limit. */
function appendTyped(reply: ReplyMode, input: string): ReplyMode {
  const typed = input.replace(/[\r\n]/g, " ");
  return reply.text.length + typed.length <= LIVE_SESSION_LIMITS.text ? { ...reply, text: reply.text + typed } : reply;
}

/** Esc cancels, Enter sends the trimmed text (nothing when blank), Backspace deletes, other input is typed. */
export function replyKey(reply: ReplyMode, input: string, key: ReplyKey): ReplyKeyResult {
  if (key.escape) return { next: LIST_MODE, send: null };
  if (key.return) {
    const text = reply.text.trim();
    return { next: LIST_MODE, send: text || null };
  }
  if (key.backspace || key.delete) return { next: { ...reply, text: reply.text.slice(0, -1) }, send: null };
  if (input && !key.ctrl && !key.meta) return { next: appendTyped(reply, input), send: null };
  return { next: reply, send: null };
}
