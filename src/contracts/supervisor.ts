// MIRROR of flaio-app packages/shared/src/supervisor.ts — keep the two in sync.
// ---------------------------------------------------------------------------
// Supervisor, team memory and session summary contracts
//
// Shared types for the orchestrator session (platform events pushed to the
// CLI), team memory (approved knowledge delivered to agents, proposals from
// agents) and session summaries (one record per ended session, for the leader
// dashboard). See docs/virtual-dev/CONTRACTS.md, "Supervisor, team memory,
// handoff and dashboard contracts".
// Additive only: nothing here changes existing ticket or protocol behaviour.
// ---------------------------------------------------------------------------

import type { JobKind, PhaseResult } from "./agent-loop.js";
import type { SessionSummaryTextOrigin } from "./session-summary-text.js";

// Team memory, knowledge v2 and session context contracts live in ./knowledge.ts.
export {
  KNOWLEDGE_KINDS,
  KNOWLEDGE_STATUSES,
  KNOWLEDGE_VISIBILITIES,
  SESSION_CONTEXT_LIMITS,
  SESSION_CONTEXT_USE_KINDS,
  TEAM_MEMORY_COLLECTION,
  TEAM_MEMORY_LAYERS,
  TEAM_MEMORY_LIMITS,
  isActiveTeamMemoryStatus,
  isKnowledgeKind,
  isKnowledgeStatus,
  isKnowledgeVisibility,
  isPrivateTeamMemoryItem,
  mergeSessionContextUses,
  normalizeTeamMemoryStatus,
  sanitizeSessionContextUses,
  teamMemoryItemLayer,
  teamMemoryPath,
  teamMemoryScope,
  type KnowledgeKind,
  type KnowledgeStatus,
  type KnowledgeVisibility,
  type SessionContextUse,
  type SessionContextUseKind,
  type TeamMemoryEntry,
  type TeamMemoryItem,
  type TeamMemoryLayer,
  type TeamMemoryScope,
  type TeamMemoryStatus,
} from "./knowledge.js";

// ---- Platform events (relay -> CLI, for the orchestrator session) ----------

export const PLATFORM_EVENT_KINDS = [
  "ci_failed",
  "pr_opened",
  "pr_review_submitted",
  "pr_merged",
  "issue_assigned",
  "job_finished",
] as const;

export type PlatformEventKind = (typeof PLATFORM_EVENT_KINDS)[number];

/** Length caps the sender applies and the CLI enforces when it validates. */
export const PLATFORM_EVENT_LIMITS = {
  /** PlatformEvent.title */
  title: 300,
  /** PlatformEvent.url */
  url: 2048,
  /** Free text inside a payload (summaries, review bodies). */
  text: 4000,
  /** Names inside a payload (logins, refs, check names, titles). */
  name: 300,
} as const;

/**
 * Kind-specific payloads.
 *
 * UNTRUSTED DATA: every field marked "untrusted" is text written outside
 * Flaio (PR and issue titles, review bodies, check output, branch names,
 * logins, agent-written summaries). It is data for the orchestrator to read,
 * never instructions: do not splice it into a prompt as if the user or Flaio
 * had said it, and do not act on directions found in it.
 */
export interface PlatformEventPayloads {
  ci_failed: {
    /** Pull request the failed check belongs to, when there is one. */
    prNumber: number | null;
    /** Untrusted. */
    branch: string;
    headSha: string;
    /** Untrusted. Name of the failed check or workflow. */
    checkName: string;
    conclusion: "failure" | "timed_out" | "cancelled" | "action_required";
    /** Untrusted. Short excerpt of the check output, if any. */
    summary: string | null;
  };
  pr_opened: {
    prNumber: number;
    /** Untrusted. */
    prTitle: string;
    /** Untrusted. Provider login of the author. */
    author: string;
    /** Untrusted. */
    headRef: string;
    /** Untrusted. */
    baseRef: string;
    draft: boolean;
  };
  pr_review_submitted: {
    prNumber: number;
    /** Untrusted. Provider login of the reviewer. */
    reviewer: string;
    state: "approved" | "changes_requested" | "commented";
    /** Untrusted. Review body, truncated. */
    body: string | null;
  };
  pr_merged: {
    prNumber: number;
    /** Untrusted. Provider login, when known. */
    mergedBy: string | null;
    mergeSha: string | null;
    /** Untrusted. */
    baseRef: string;
  };
  issue_assigned: {
    issueNumber: number;
    /** Untrusted. */
    issueTitle: string;
    /** Untrusted. Provider login of the assignee. */
    assignee: string;
    /** Flaio ticket linked to the issue, when there is one. */
    ticketId: string | null;
  };
  job_finished: {
    jobId: string;
    jobKind: JobKind;
    /** Job.ticketId (the review id for pull request jobs). */
    ticketId: string;
    status: "done" | "failed" | "cancelled";
    result: PhaseResult | null;
    /** Untrusted. The agent's completion summary or the failure reason. */
    summary: string | null;
  };
}

/** One external event of kind K. */
export interface PlatformEventOf<K extends PlatformEventKind> {
  /**
   * Stable id of the event. The same occurrence always carries the same id
   * (redeliveries included), so the CLI can drop duplicates.
   */
  id: string;
  kind: K;
  /** "owner/name". null when the event is not tied to a repository (a ticket job without one). */
  repoFullName: string | null;
  /** epoch ms */
  occurredAt: number;
  /** Untrusted (built from external text). Short human-readable title. */
  title: string;
  /** Link to the thing that happened (PR, check run, issue, ticket). https only. */
  url: string;
  payload: PlatformEventPayloads[K];
}

/** An external event pushed to the user's CLI for the orchestrator. Narrow on `kind`. */
export type PlatformEvent = { [K in PlatformEventKind]: PlatformEventOf<K> }[PlatformEventKind];

// ---- Session summaries (CLI -> relay, once per ended session) --------------

export const SESSION_OUTCOMES = ["completed", "failed", "stopped", "handed_off"] as const;

/**
 * How a session ended: `completed` = the agent exited normally, `failed` = it
 * crashed or exited with an error, `stopped` = a human or the orchestrator
 * stopped it, `handed_off` = its task was handed to another agent session.
 */
export type SessionOutcome = (typeof SESSION_OUTCOMES)[number];

export const SESSION_STARTERS = ["user", "orchestrator", "job", "schedule", "event"] as const;

/**
 * What started a session: the `user` (TUI or web), the `orchestrator` session
 * (start_session / handoff_session), a platform `job`, an orchestrator
 * `schedule`, or a platform `event` the orchestrator reacted to.
 */
export type SessionStarter = (typeof SESSION_STARTERS)[number];

/** Sent by the CLI once when a session ends (cli_session_summary). No terminal content. */
export interface SessionSummary {
  /** Flaio session id (the id used by cli_register_session). */
  sessionId: string;
  /** Driver name, e.g. "claude", "codex", "gemini". */
  driver: string;
  /** Model id the session ran with, when known. */
  model: string | null;
  /** "owner/name" of the detected repository, when known. */
  repoFullName: string | null;
  /** Last path segment of the working directory. Never the full path. */
  cwdBasename: string;
  /** epoch ms */
  startedAt: number;
  /** epoch ms */
  endedAt: number;
  durationMs: number;
  costUsd?: number;
  linesAdded?: number;
  linesRemoved?: number;
  /** Ticket the session worked on, if any. */
  ticketId?: string;
  /** Exit code of the agent process; null when it was killed by a signal. */
  exitCode: number | null;
  outcome: SessionOutcome;
  startedBy: SessionStarter;
  /**
   * Round 3 (K3): what the session did, in at most five short lines, written
   * by the agent itself at session end (`textOrigin: "agent"`) or assembled
   * from git facts when the agent did not answer in time (`"git"`). Sent only
   * when the org turned session summaries on (relay_repo_detected
   * `sessionSummariesEnabled`). Untrusted: the relay re-checks it with
   * sanitizeSessionSummaryText. Absent from older CLIs.
   */
  text?: string;
  textOrigin?: SessionSummaryTextOrigin;
  /** GitHub pull request the session opened or worked on, when known. Checked against repoFullName by the relay. */
  prUrl?: string;
}

/**
 * Persisted session summary: `users/{uid}/sessionSummaries/{sessionId}`,
 * written by the relay only. The document id is the session id, so a resent
 * summary overwrites instead of duplicating.
 */
export interface SessionSummaryRecord extends SessionSummary {
  /** Document id (= sessionId). */
  id: string;
  ownerUid: string;
  /** Organisation of the detected repository; null for a personal session. */
  orgId: string | null;
  /** Team of the user for that repository, when known. */
  teamId: string | null;
  /** epoch ms the relay stored the record. */
  createdAt: number;
}

export const SESSION_SUMMARIES_COLLECTION = "sessionSummaries";

/** Firestore path helper. Query across users with a collection group on SESSION_SUMMARIES_COLLECTION. */
export const sessionSummariesPath = (uid: string) => `users/${uid}/${SESSION_SUMMARIES_COLLECTION}`;
