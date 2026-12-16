// ---------------------------------------------------------------------------
// Building a session summary from an ended session (pure): see
// session-summary.ts for when one is sent and what it may carry.
// ---------------------------------------------------------------------------

import path from "node:path";
import type { SessionOutcome, SessionSummary } from "../contracts/supervisor.js";
import type { SessionState } from "../store/app-store.js";

/** The fields of an ended session a summary is built from (a SessionState of the app store). */
export type EndedSession = Pick<
  SessionState,
  | "id"
  | "reportId"
  | "driverName"
  | "cwd"
  | "modelId"
  | "totalCostUsd"
  | "totalLinesAdded"
  | "totalLinesRemoved"
  | "exitCode"
  | "exitSignal"
  | "startedBy"
  | "startedAt"
>;

/** What the store state of a session does not know. */
export interface SessionSummaryFacts {
  /** "owner/name" from repo detection; null when the repository was not detected. */
  repoFullName: string | null;
  ticketId?: string;
  /** epoch ms; used when the session state has no start time. */
  startedAt?: number;
  /** epoch ms */
  endedAt: number;
  /** Outcome set by whoever ended the session (markSessionOutcome); otherwise derived from the exit. */
  outcome?: SessionOutcome;
}

/**
 * How the session ended, from what the store recorded.
 *
 * The app store records an exit code only when the agent process exited by
 * itself. A session closed through closeSession() (the user closed the tab,
 * the web app or a job runner closed it) is killed without an exit event, so
 * it has neither a code nor a signal: `stopped`.
 */
export function deriveExit(session: Pick<SessionState, "exitCode" | "exitSignal">): {
  exitCode: number | null;
  outcome: SessionOutcome;
} {
  if (session.exitSignal) return { exitCode: null, outcome: "failed" };
  if (session.exitCode === undefined) return { exitCode: null, outcome: "stopped" };
  return { exitCode: session.exitCode, outcome: session.exitCode === 0 ? "completed" : "failed" };
}

function finiteOrUndefined(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Build the summary of an ended session. Pure: no stores, no clock. */
export function buildSessionSummary(session: EndedSession, facts: SessionSummaryFacts): SessionSummary {
  const exit = deriveExit(session);
  const endedAt = facts.endedAt;
  const startedAt = Math.min(session.startedAt ?? facts.startedAt ?? endedAt, endedAt);
  const costUsd = finiteOrUndefined(session.totalCostUsd);
  const linesAdded = finiteOrUndefined(session.totalLinesAdded);
  const linesRemoved = finiteOrUndefined(session.totalLinesRemoved);

  return {
    // Globally unique (see the header). A state without one only exists in
    // tests: the app store gives every session a reportId.
    sessionId: session.reportId ?? session.id,
    driver: session.driverName,
    model: session.modelId ?? null,
    repoFullName: facts.repoFullName,
    // Last segment only: the full path can name the user and their directories.
    cwdBasename: path.basename(session.cwd),
    startedAt,
    endedAt,
    durationMs: endedAt - startedAt,
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(linesAdded !== undefined ? { linesAdded } : {}),
    ...(linesRemoved !== undefined ? { linesRemoved } : {}),
    ...(facts.ticketId ? { ticketId: facts.ticketId } : {}),
    exitCode: exit.exitCode,
    outcome: facts.outcome ?? exit.outcome,
    startedBy: session.startedBy ?? "user",
  };
}
