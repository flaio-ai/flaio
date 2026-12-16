// MIRROR of flaio-app packages/shared/src/session-summary-text.ts — keep the two in sync.
/**
 * Round 3 (K3): the text of an automatic session summary and the team
 * memory note the relay writes from it.
 *
 * The CLI asks the agent for at most five short lines when a session ends
 * (or assembles them from git facts) and sends them as
 * `cli_session_summary.summary.text`. The relay turns that into a
 * `kind: "summary"` TeamMemoryEntry, visible to the session's team. Both
 * sides use the helpers here so the limits cannot drift apart.
 */

export const SESSION_SUMMARY_TEXT_ORIGINS = ["agent", "git"] as const;
/** `agent`: the session's own agent wrote it. `git`: Flaio assembled it from git facts (fallback). */
export type SessionSummaryTextOrigin = (typeof SESSION_SUMMARY_TEXT_ORIGINS)[number];

export const SESSION_SUMMARY_TEXT_LIMITS = {
  /** most lines kept */
  lines: 5,
  /** longest line kept (longer lines are cut with an ellipsis) */
  lineChars: 300,
  /** longest PR url accepted */
  prUrl: 300,
} as const;

/** Longest stored summary text: lines * lineChars plus the newlines between them. */
export const SESSION_SUMMARY_TEXT_MAX_CHARS =
  SESSION_SUMMARY_TEXT_LIMITS.lines * SESSION_SUMMARY_TEXT_LIMITS.lineChars + SESSION_SUMMARY_TEXT_LIMITS.lines - 1;

export function isSessionSummaryTextOrigin(value: unknown): value is SessionSummaryTextOrigin {
  return typeof value === "string" && (SESSION_SUMMARY_TEXT_ORIGINS as readonly string[]).includes(value);
}

// Control characters except newline and tab; tabs become spaces below.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f\u2028\u2029]/g;
// Leading list markers the agent may add ("- ", "* ", "1. ").
const LIST_MARKER = /^(?:[-*•–]|\d{1,2}[.)])(?:\s+|$)/;

function capLine(line: string): string {
  const max = SESSION_SUMMARY_TEXT_LIMITS.lineChars;
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/**
 * The summary text as stored: control characters removed, list markers and
 * blank lines dropped, at most `lines` lines of at most `lineChars` each.
 * Null when nothing usable is left or the input is not a string.
 */
export function sanitizeSessionSummaryText(input: unknown): string | null {
  if (typeof input !== "string") return null;
  // Bound the work on hostile input before splitting.
  const bounded = input.slice(0, SESSION_SUMMARY_TEXT_MAX_CHARS * 4);
  const lines = bounded
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, " ")
    .split("\n")
    .map((l) => l.replace(CONTROL_CHARS, "").replace(/\s+/g, " ").trim().replace(LIST_MARKER, "").trim())
    .filter((l) => l.length > 0)
    .slice(0, SESSION_SUMMARY_TEXT_LIMITS.lines)
    .map(capLine);
  return lines.length > 0 ? lines.join("\n") : null;
}

export interface GitHubPrRef {
  /** "owner/name" as written in the url. */
  repoFullName: string;
  number: number;
  /** Canonical url: https://github.com/{owner}/{name}/pull/{number} */
  url: string;
}

const PR_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\/pull\/(\d{1,9})\/?(?:[?#].*)?$/;

/**
 * A GitHub pull request url, canonicalised. When `repoFullName` is given the
 * url must point into that repository (case-insensitive), so a summary can
 * only link a PR of the session's own repository. Null otherwise.
 */
export function parseGitHubPrUrl(input: unknown, repoFullName?: string | null): GitHubPrRef | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (trimmed.length === 0 || trimmed.length > SESSION_SUMMARY_TEXT_LIMITS.prUrl) return null;
  const m = PR_URL_RE.exec(trimmed);
  if (!m) return null;
  const owner = m[1];
  const name = m[2];
  const number = Number(m[3]);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  if (owner === "." || owner === ".." || name === "." || name === "..") return null;
  const full = `${owner}/${name}`;
  if (repoFullName !== undefined && (repoFullName === null || repoFullName.toLowerCase() !== full.toLowerCase())) {
    return null;
  }
  return { repoFullName: full, number, url: `https://github.com/${full}/pull/${number}` };
}

/** Document id of the summary note of a session run: stable, so a resent summary replaces its note. */
export function sessionSummaryNoteId(summaryDocId: string): string {
  return `summary_${summaryDocId}`;
}
