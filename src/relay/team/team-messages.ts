// ---------------------------------------------------------------------------
// Pure helpers of the Team view connection: reading untrusted relay messages,
// the reconnect delay, and the text shown for the relay's error codes.
// ---------------------------------------------------------------------------

import { sanitizeDisplayText } from "../../terminal/safe-text.js";

/** Longest wait between reconnect attempts. */
export const RECONNECT_MAX_MS = 30_000;

const ANSWER_ERRORS: Record<string, string> = {
  not_allowed: "not allowed: only the owner can approve",
  unknown_request: "already answered",
  answered_local: "already answered in the terminal",
  session_gone: "the session ended",
  cli_offline: "the owner's CLI is offline",
  invalid_answer: "that answer does not fit the question",
  lookup_failed: "could not check access, try again",
  offline: "not connected to the relay",
  timeout: "no reply from the relay",
};

const STREAM_ERRORS: Record<string, string> = {
  not_member: "You are not a member of this workspace (flaio workspace use …)",
  lookup_failed: "Could not check your membership; retrying on reconnect",
  too_many_subscriptions: "Too many workspace streams open",
  invalid_workspace: "This workspace id is not valid",
};

/** What the TUI shows for an answer refused by the relay (or not sent). */
export function describeAnswerError(code: string): string {
  return ANSWER_ERRORS[code] ?? sanitizeDisplayText(code);
}

/** What the TUI shows when the relay refused the workspace stream. */
export function describeStreamError(code: string): string {
  return STREAM_ERRORS[code] ?? `Workspace stream refused (${sanitizeDisplayText(code)})`;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A non-empty string of at most `max` characters, or null. */
export function boundedText(value: unknown, max = 4096): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
}

/** The message of a thrown value, for a log line. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A relay frame as JSON, or null when it is not JSON. */
export function parseRelayFrame(raw: string): { message: unknown } | null {
  try {
    return { message: JSON.parse(raw) as unknown };
  } catch {
    return null;
  }
}

/** Exponential backoff: base doubled per attempt (at most 2^5), capped at RECONNECT_MAX_MS. */
export function reconnectDelay(attempt: number, baseMs: number): number {
  return Math.min(RECONNECT_MAX_MS, baseMs * 2 ** Math.min(attempt, 5));
}

/** The error code of a refused answer result ("failed" when the relay sent none). */
export function answerResultError(error: unknown): string {
  return typeof error === "string" && error ? error : "failed";
}
