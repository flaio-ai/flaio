import { gitErrorMessage } from "./pr-checkout.js";

interface GitFailure {
  message?: unknown;
  stderr?: unknown;
  code?: unknown;
  signal?: unknown;
  killed?: unknown;
}

const COMMAND_LINE = /^Command failed:/;

const hasText = (value: unknown): boolean => typeof value === "string" && value.trim() !== "";

/**
 * Why a git call failed, for a log. A call that failed without a word on
 * stderr has its whole command line as message, `-c` settings with
 * credentials included: that is never repeated.
 */
export function gitFailureReason(err: unknown, max = 300): string {
  const failure = (err ?? {}) as GitFailure;
  if (hasText(failure.stderr) || !COMMAND_LINE.test(String(failure.message))) return gitErrorMessage(err, max);
  if (failure.killed) return "git timed out";
  return `git failed (${String(failure.code ?? failure.signal ?? "unknown reason")})`;
}
