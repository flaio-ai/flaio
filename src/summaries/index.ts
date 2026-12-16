// ---------------------------------------------------------------------------
// Automatic session summaries (round 3, K3): the agent's own five-line
// account of a finished session, sent as cli_session_summary.summary.text
// when the org turned session summaries on. The relay stores it as a
// kind:"summary" team memory note.
//
// Entry points:
//   - summarizeFromTranscript: for any ended session with a local transcript
//     (sessions Flaio started, and the observed-sessions daemon's).
//   - isSummaryWorthy / countCommitsSince: which sessions get a summary.
// ---------------------------------------------------------------------------

export {
  summarizeFromTranscript,
  summaryRunEnv,
  runHeadless,
  SUMMARY_RUN_ENV,
  TRANSCRIPT_SUMMARY_DEFAULTS,
  type TranscriptSummaryInput,
  type TranscriptSummaryDeps,
  type SummaryTextResult,
  type SummaryFallbackReason,
} from "./transcript-summary.js";
export { buildGitFactsSummary, countCommitsSince, commitSubjectsSince } from "./git-facts.js";
export { buildSummaryRequest, parseSummaryAnswer, summaryMarkers } from "./summary-format.js";

/** A session shorter than this gets a summary only when it made a commit. */
export const SUMMARY_MIN_DURATION_MS = 5 * 60_000;

export interface SummaryWorthiness {
  /** epoch ms */
  startedAt: number;
  /** epoch ms */
  endedAt: number;
  /** Commits made during the session. */
  commitCount: number;
  /** The session's task was handed to another session (its note already carries the story). */
  handedOff?: boolean;
}

/**
 * Whether an ended session deserves a summary: never a handed-off one;
 * otherwise one that ran at least SUMMARY_MIN_DURATION_MS or made a commit.
 */
export function isSummaryWorthy(s: SummaryWorthiness): boolean {
  if (s.handedOff) return false;
  if (s.commitCount > 0) return true;
  return Number.isFinite(s.endedAt - s.startedAt) && s.endedAt - s.startedAt >= SUMMARY_MIN_DURATION_MS;
}
