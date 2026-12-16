// ---------------------------------------------------------------------------
// Answering an attention item: the key presses and text that answer it in
// the agent's terminal, per driver. Pure: the tracker runs the steps.
// ---------------------------------------------------------------------------

import { LIVE_SESSION_LIMITS, type AttentionAnswer } from "../../contracts/live-sessions.js";
import type { OpenAttention } from "./extract.js";

/** Keys of a driver's approval dialog. */
export interface ApprovalKeys {
  /** Accepts the request once. */
  allow: string;
  /** Rejects it (the agent then waits for what to do instead). */
  deny: string;
}

const ESC = "\x1b";

/**
 * Claude Code: "1. Yes" / "2. Yes, and don't ask again" / "3. No, and tell
 * Claude what to do differently (esc)"; a digit picks an option.
 * Codex: "y" approves once, Esc rejects.
 * Others: Enter takes the highlighted default (allow once), Esc rejects.
 */
const APPROVAL_KEYS: Record<string, ApprovalKeys> = {
  claude: { allow: "1", deny: ESC },
  codex: { allow: "y", deny: ESC },
};

const DEFAULT_APPROVAL_KEYS: ApprovalKeys = { allow: "\r", deny: ESC };

export function approvalKeysFor(driverName: string): ApprovalKeys {
  return APPROVAL_KEYS[driverName] ?? DEFAULT_APPROVAL_KEYS;
}

/** Gap after a key press that closes a dialog, before typing at the prompt it reveals. */
export const DIALOG_CLOSE_DELAY_MS = 400;

export type AnswerStep =
  /** Raw key bytes (a dialog key). */
  | { kind: "keys"; data: string }
  /** Text typed at the agent's prompt (sanitised by the typer), then Enter. */
  | { kind: "type"; text: string }
  | { kind: "wait"; ms: number };

export type AnswerPlan = { ok: true; steps: AnswerStep[] } | { ok: false; error: AnswerError };

/**
 * not_supported: the answer does not fit the item (an option for an approval,
 * allow for a question). unknown_option: not one of the offered options.
 */
export type AnswerError = "not_supported" | "unknown_option";

/** Keys that pick option `index` (0-based) of a select dialog: its digit, or arrows then Enter. */
export function selectOptionKeys(index: number): string {
  if (index < 9) return String(index + 1);
  return `${"\x1b[B".repeat(index)}\r`;
}

function textOf(answer: AttentionAnswer): string | null {
  if (answer.type === "text") return answer.text.slice(0, LIVE_SESSION_LIMITS.text);
  if (answer.type === "deny" && answer.reason) return answer.reason.slice(0, LIVE_SESSION_LIMITS.text);
  return null;
}

/** Wait for the dialog to close, then type `text`; nothing without text. */
export function typeAfterDialog(text: string | null): AnswerStep[] {
  return text
    ? [
        { kind: "wait", ms: DIALOG_CLOSE_DELAY_MS },
        { kind: "type", text },
      ]
    : [];
}

/** The steps that answer `item` with `answer` in a `driverName` session. */
export function planAnswer(item: OpenAttention, answer: AttentionAnswer, driverName: string): AnswerPlan {
  const keys = approvalKeysFor(driverName);
  switch (item.channel) {
    case "permission": {
      if (answer.type === "allow") return { ok: true, steps: [{ kind: "keys", data: keys.allow }] };
      if (answer.type === "deny" || answer.type === "text") {
        // Text on an approval is "No, and do this instead".
        const reason = textOf(answer);
        return { ok: true, steps: [{ kind: "keys", data: keys.deny }, ...typeAfterDialog(reason)] };
      }
      return { ok: false, error: "not_supported" };
    }

    case "choice": {
      const options = item.attention.options ?? [];
      if (answer.type === "option") {
        const index = options.indexOf(answer.option);
        if (index < 0) return { ok: false, error: "unknown_option" };
        return { ok: true, steps: [{ kind: "keys", data: selectOptionKeys(index) }] };
      }
      if (answer.type === "deny" || answer.type === "text") {
        // Decline the dialog, then say what to do at the prompt.
        const text = textOf(answer);
        return { ok: true, steps: [{ kind: "keys", data: ESC }, ...typeAfterDialog(text)] };
      }
      return { ok: false, error: "not_supported" };
    }

    case "prompt": {
      if (answer.type === "text") return { ok: true, steps: [{ kind: "type", text: answer.text }] };
      if (answer.type === "option") {
        const options = item.attention.options ?? [];
        if (!options.includes(answer.option)) return { ok: false, error: "unknown_option" };
        return { ok: true, steps: [{ kind: "type", text: answer.option }] };
      }
      return { ok: false, error: "not_supported" };
    }
  }
}
