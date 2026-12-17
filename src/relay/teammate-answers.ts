// ---------------------------------------------------------------------------
// Which answers from the web this CLI applies, by who sent them.
//
// The relay already limits teammates; this is the CLI's own check, so a
// compromised or older relay cannot type a teammate's text into the owner's
// agent. The owner's own answers pass unchanged. A teammate may pick one of
// the item's offered options (exact match). Free text from a
// teammate is refused unless the owner turned on allowTeammateTextAnswers;
// then it is typed without a leading command prefix or control characters.
// Approvals stay owner-only.
// ---------------------------------------------------------------------------

import type { AttentionAnswer, SessionAttention } from "../contracts/live-sessions.js";

/** The item being answered; undefined when the CLI no longer has it open. */
export type AnsweredItem = Pick<SessionAttention, "kind" | "options"> | undefined;

export interface TeammateAnswerPolicy {
  /** The signed-in user's uid; null when unknown (every answer then counts as a teammate's). */
  ownUid: string | null;
  /** The owner's setting: teammates may answer questions with free text. */
  allowTeammateTextAnswers: boolean;
}

export type TeammateAnswerError = "owner_only" | "empty_text";

export type TeammateAnswerVerdict =
  | { ok: true; answer: AttentionAnswer }
  | { ok: false; error: TeammateAnswerError };

const CONTROL_CHARS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g;
/**
 * Invisible format characters (zero-width space, word joiner, BOM, bidi
 * overrides, ...), except the zero-width joiner and non-joiner: emoji
 * sequences and Persian or Indic text need them. At the start they are
 * removed with the command prefix (LEADING_COMMAND_PREFIX).
 */
const FORMAT_CHARS = /(?![\u200c\u200d])\p{Cf}/gu;
/**
 * `!` runs a shell command, `/` a slash command, `#` saves a memory, `&`
 * backgrounds a task. Whitespace and format characters in front of one are
 * removed with it, so nothing invisible can hide a prefix.
 */
const LEADING_COMMAND_PREFIX = /^[\s\p{Cf}!/#&]+/u;

export function isOwnersAnswer(answeredByUid: string, ownUid: string | null): boolean {
  return ownUid !== null && ownUid !== "" && answeredByUid === ownUid;
}

/** A teammate's free text, safe to type at the agent's prompt: no control characters, no command prefix. */
export function neutralizeTeammateText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(CONTROL_CHARS, "")
    .replace(FORMAT_CHARS, "")
    .replace(LEADING_COMMAND_PREFIX, "");
}

function teammateTextVerdict(text: string, policy: TeammateAnswerPolicy): TeammateAnswerVerdict {
  if (!policy.allowTeammateTextAnswers) return { ok: false, error: "owner_only" };
  const safe = neutralizeTeammateText(text);
  return safe ? { ok: true, answer: { type: "text", text: safe } } : { ok: false, error: "empty_text" };
}

function isOfferedOption(item: AnsweredItem, option: string): boolean {
  return (item?.options ?? []).includes(option);
}

/** Whether a teammate's answer to `item` is applied, and in what form. */
export function teammateAnswerVerdict(
  answer: AttentionAnswer,
  item: AnsweredItem,
  policy: TeammateAnswerPolicy,
): TeammateAnswerVerdict {
  if (!item || item.kind === "approval") return { ok: false, error: "owner_only" };
  if (answer.type === "option") {
    return isOfferedOption(item, answer.option) ? { ok: true, answer } : { ok: false, error: "owner_only" };
  }
  if (answer.type === "text") return teammateTextVerdict(answer.text, policy);
  return { ok: false, error: "owner_only" };
}

/** The answer to apply for `answeredByUid`: the owner's unchanged, a teammate's through the policy. */
export function remoteAnswerVerdict(
  answer: AttentionAnswer,
  answeredByUid: string,
  item: AnsweredItem,
  policy: TeammateAnswerPolicy,
): TeammateAnswerVerdict {
  return isOwnersAnswer(answeredByUid, policy.ownUid)
    ? { ok: true, answer }
    : teammateAnswerVerdict(answer, item, policy);
}
