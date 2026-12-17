// ---------------------------------------------------------------------------
// Session summary: the request the agent gets when its session ends, and the
// parser for its answer. Same scheme as the handoff note
// (src/handoff/note-format.ts): a fixed one-line request naming two markers
// in lower case, asked back in UPPER CASE, so an echo of the request can
// never be mistaken for the answer.
// ---------------------------------------------------------------------------

import { parseGitHubPrUrl, sanitizeSessionSummaryText } from "../contracts/session-summary-text.js";
import { extractMarkedBlock, newHandoffNonce } from "../handoff/note-format.js";

/** A fresh id for one summary request (hex, lower case). */
export const newSummaryNonce = newHandoffNonce;

/** The marker lines the agent's summary starts and ends with. */
export function summaryMarkers(nonce: string): { begin: string; end: string } {
  const id = nonce.toUpperCase();
  return { begin: `FLAIO-SUMMARY-BEGIN-${id}`, end: `FLAIO-SUMMARY-END-${id}` };
}

/** The request given to the agent. One line, fixed apart from the nonce. */
export function buildSummaryRequest(nonce: string): string {
  const id = nonce.toLowerCase();
  return [
    "Flaio session summary request: this session has ended and your teammates will read a short summary of it.",
    "Do not edit files or run commands.",
    "Reply with the summary in plain text and nothing else.",
    `First line: the marker flaio-summary-begin-${id} written in UPPER CASE.`,
    "Then at most five short lines: what you did and why, what is left, and anything a teammate should know (decisions, gotchas).",
    "No secrets, tokens or personal data.",
    'If you opened or updated a GitHub pull request, add one more line starting with "PR:" followed by its URL.',
    `Last line: the marker flaio-summary-end-${id} written in UPPER CASE.`,
  ].join(" ");
}

export type ParseSummaryResult =
  | { ok: true; text: string; prUrl: string | null }
  | { ok: false; reason: "no_markers" | "incomplete" | "empty" };

const PR_LINE = /^[*_\s]*PR[*_\s]*:\s*(\S+)/i;

/**
 * The agent's summary out of its output (ANSI stripped). The PR line is
 * taken out of the text; it is kept only when it is a GitHub pull request
 * url, of `repoFullName` when that is known.
 */
export function parseSummaryAnswer(text: string, nonce: string, repoFullName?: string | null): ParseSummaryResult {
  const { begin, end } = summaryMarkers(nonce);
  const block = extractMarkedBlock(text, begin, end);
  if (!block.ok) return block;

  const prUrl = firstPrUrl(block.lines, repoFullName ?? undefined);
  const lines = block.lines.filter((line) => !PR_LINE.test(line.trim()));
  const summary = sanitizeSessionSummaryText(lines.join("\n"));
  return summary ? { ok: true, text: summary, prUrl } : { ok: false, reason: "empty" };
}

/** The first "PR:" line whose value is a GitHub pull request url (of `repoFullName` when given), else null. */
export function firstPrUrl(lines: readonly string[], repoFullName: string | undefined): string | null {
  const candidates = lines
    .map((line) => PR_LINE.exec(line.trim())?.[1])
    .filter((value): value is string => value !== undefined);
  const urls = candidates.map((value) => parseGitHubPrUrl(value.replace(/[<>)\].,]+$/, ""), repoFullName)?.url ?? null);
  return urls.find((url): url is string => url !== null) ?? null;
}
