// ---------------------------------------------------------------------------
// K3 automatic summaries for observed sessions, sent at session end.
//
// The summariser lives in K3's src/summaries/ (agreed interface below). It
// runs `claude -p --resume <id> --fork-session` with FLAIO_SUMMARY_RUN=1, which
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
import type { EndedObservedSession } from "./observed-sessions.js";

/** K3 summariser input (src/summaries/index.ts, summarizeFromTranscript). */
export interface TranscriptSummaryInput {
  transcriptPath: string;
  cwd: string;
  driver: string;
  agentSessionId?: string | null;
  startedAt: number;
  endedAt: number;
  repoFullName?: string | null;
  timeoutMs?: number;
}

export interface SummaryTextResult {
  text: string;
  origin: "agent" | "git";
  prUrl: string | null;
}

export interface Summarizer {
  summarizeFromTranscript(input: TranscriptSummaryInput): Promise<SummaryTextResult>;
  isSummaryWorthy(input: { startedAt: number; endedAt: number; commitCount: number; handedOff?: boolean }): boolean;
  countCommitsSince(cwd: string, sinceMs: number): Promise<number>;
}

function isFn(value: unknown): value is (...args: never[]) => unknown {
  return typeof value === "function";
}

/**
 * Load K3's summariser when this build has it, else null (summaries are then
 * skipped). The specifier is computed so the build does not depend on the
 * module existing yet; the shape is checked at runtime.
 */
export async function loadSummarizer(): Promise<Summarizer | null> {
  const specifier = ["..", "summaries", "index.js"].join("/");
  let mod: unknown;
  try {
    mod = await import(specifier);
  } catch {
    return null;
  }
  if (typeof mod !== "object" || mod === null) return null;
  const m = mod as Record<string, unknown>;
  const summarize = m.summarizeFromTranscript;
  const worthy = m.isSummaryWorthy;
  const count = m.countCommitsSince;
  if (!isFn(summarize) || !isFn(worthy) || !isFn(count)) return null;
  return {
    summarizeFromTranscript: (input) => (summarize as Summarizer["summarizeFromTranscript"])(input),
    isSummaryWorthy: (input) => (worthy as Summarizer["isSummaryWorthy"])(input),
    countCommitsSince: (cwd, since) => (count as Summarizer["countCommitsSince"])(cwd, since),
  };
}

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
  if (!summarizer || ended.reason === "shutdown") return null;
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
    // K3's optional SessionSummary fields (text, textOrigin, prUrl).
    const text = { text: result.text, textOrigin: result.origin, ...(result.prUrl ? { prUrl: result.prUrl } : {}) };
    const summary: SessionSummary = { ...base, ...text };
    return { type: "cli_session_summary", summary };
  } catch {
    return null;
  }
}
