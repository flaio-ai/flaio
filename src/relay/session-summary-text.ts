// ---------------------------------------------------------------------------
// Round 3 (K3): the five-line text of a session summary, written by the
// session's own agent from its local transcript when the session is worth it
// (isSummaryWorthy). The transcript never leaves the machine; only the text
// does, inside cli_session_summary.
// ---------------------------------------------------------------------------

import type { SessionSummary } from "../contracts/supervisor.js";
import type { AgentSessionInfo } from "../agents/agent-session.js";
import type { SessionState } from "../store/app-store.js";
import { isSummaryWorthy, type SummaryTextResult, type TranscriptSummaryInput } from "../summaries/index.js";

export interface SummaryTextDeps {
  /** The agent's summary text (summarizeFromTranscript). */
  summarize: (input: TranscriptSummaryInput) => Promise<SummaryTextResult>;
  /** Commits made in `cwd` since `sinceMs`. */
  countCommits: (cwd: string, sinceMs: number) => Promise<number>;
  log: (line: string) => void;
}

/** What the agent is asked to summarise. */
export function summaryTextInput(
  session: Pick<SessionState, "cwd" | "driverName" | "modelId">,
  summary: Pick<SessionSummary, "startedAt" | "endedAt" | "repoFullName">,
  agentInfo: AgentSessionInfo | undefined,
): TranscriptSummaryInput & { repoFullName: string | null } {
  return {
    transcriptPath: agentInfo?.transcriptPath ?? "",
    agentSessionId: agentInfo?.agentSessionId ?? null,
    cwd: session.cwd,
    driver: session.driverName,
    model: session.modelId ?? null,
    startedAt: summary.startedAt,
    endedAt: summary.endedAt,
    repoFullName: summary.repoFullName,
  };
}

/** The summary with the agent's text (and the PR it found, if any). */
export function withSummaryText(summary: SessionSummary, result: SummaryTextResult): SessionSummary {
  return {
    ...summary,
    text: result.text,
    textOrigin: result.origin,
    ...(result.prUrl ? { prUrl: result.prUrl } : {}),
  };
}

/** The log line of a summary text: where it came from, and why it fell back. */
export function summaryTextLogLine(sessionId: string, result: Pick<SummaryTextResult, "origin" | "fallbackReason">): string {
  return `relay: summary text for ${sessionId} (${result.origin}${result.fallbackReason ? `: ${result.fallbackReason}` : ""})`;
}

/**
 * The summary with its text when the session is worth it, else unchanged.
 * Rejects when summarising fails; the caller then sends it without text.
 */
export async function addSummaryText(
  session: SessionState,
  summary: SessionSummary,
  agentInfo: AgentSessionInfo | undefined,
  deps: SummaryTextDeps,
): Promise<SessionSummary> {
  const commitCount = await deps.countCommits(session.cwd, summary.startedAt).catch(() => 0);
  if (!isSummaryWorthy({ startedAt: summary.startedAt, endedAt: summary.endedAt, commitCount, handedOff: false })) return summary;
  const result = await deps.summarize(summaryTextInput(session, summary, agentInfo));
  deps.log(summaryTextLogLine(session.id, result));
  return withSummaryText(summary, result);
}
