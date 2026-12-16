// ---------------------------------------------------------------------------
// K3 automatic summaries for observed sessions, sent at session end.
//
// The summariser is K3's src/summaries/. It runs `claude -p --resume <id> --fork-session` with FLAIO_SUMMARY_RUN=1, which
// relay-hook.sh and relay-hook-rpc.mjs drop, so a summary run never becomes an
// observed session itself.
//
// Gates (all must hold): the relay detected the repository with
// sessionSummariesEnabled (absent = off), the session is worth it (K3's
// isSummaryWorthy: at least 5 minutes or a commit), and the session ended
// normally or its process went away (never on daemon shutdown).
// ---------------------------------------------------------------------------

import path from "node:path";
import type { SessionSummary } from "../contracts/supervisor.js";
import type { CliSessionSummaryMsg } from "../relay/relay-protocol.js";
import {
  countCommitsSince,
  isSummaryWorthy,
  summarizeFromTranscript,
  type SummaryTextResult,
  type SummaryWorthiness,
  type TranscriptSummaryInput,
} from "../summaries/index.js";
import type { EndedObservedSession } from "./observed-sessions.js";

/** K3's summariser (src/summaries), injectable for tests. */
export interface Summarizer {
  summarizeFromTranscript(input: TranscriptSummaryInput): Promise<SummaryTextResult>;
  isSummaryWorthy(input: SummaryWorthiness): boolean;
  countCommitsSince(cwd: string, sinceMs: number): Promise<number>;
}

export const defaultSummarizer: Summarizer = {
  summarizeFromTranscript: (input) => summarizeFromTranscript(input),
  isSummaryWorthy,
  countCommitsSince,
};

/** Timeout for the summary run (K3's default is 60 s). */
export const OBSERVED_SUMMARY_TIMEOUT_MS = 60_000;

/**
 * Build the cli_session_summary for an ended observed session, or null when a
 * gate says no. Never throws.
 */
export async function buildObservedSummary(
  ended: EndedObservedSession,
  summarizer: Summarizer | null,
): Promise<CliSessionSummaryMsg | null> {
  if (!summarizer || ended.reason === "shutdown" || ended.reason === "evicted") return null;
  if (!ended.repo?.summariesEnabled || !ended.transcriptPath) return null;
  try {
    const commitCount = ended.cwd ? await summarizer.countCommitsSince(ended.cwd, ended.startedAt) : 0;
    if (!summarizer.isSummaryWorthy({ startedAt: ended.startedAt, endedAt: ended.endedAt, commitCount })) return null;
    const result = await summarizer.summarizeFromTranscript({
      transcriptPath: ended.transcriptPath,
      cwd: ended.cwd,
      driver: "claude",
      agentSessionId: ended.claudeSessionId,
      startedAt: ended.startedAt,
      endedAt: ended.endedAt,
      repoFullName: ended.repo.repoFullName,
      model: ended.metadata.model ?? null,
      timeoutMs: OBSERVED_SUMMARY_TIMEOUT_MS,
    });
    const base: SessionSummary = {
      sessionId: ended.sessionId,
      driver: "claude",
      model: ended.metadata.model ?? null,
      repoFullName: ended.repo.repoFullName,
      cwdBasename: path.basename(ended.cwd) || "",
      startedAt: ended.startedAt,
      endedAt: ended.endedAt,
      durationMs: Math.max(0, ended.endedAt - ended.startedAt),
      exitCode: null,
      outcome: "completed",
      startedBy: "user",
      ...(ended.metadata.costUsd !== undefined ? { costUsd: ended.metadata.costUsd } : {}),
      ...(ended.metadata.linesAdded !== undefined ? { linesAdded: ended.metadata.linesAdded } : {}),
      ...(ended.metadata.linesRemoved !== undefined ? { linesRemoved: ended.metadata.linesRemoved } : {}),
    };
    const summary: SessionSummary = {
      ...base,
      text: result.text,
      textOrigin: result.origin,
      ...(result.prUrl ? { prUrl: result.prUrl } : {}),
    };
    return { type: "cli_session_summary", summary };
  } catch {
    return null;
  }
}
