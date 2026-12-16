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

// ---- Team memory -----------------------------------------------------------

/**
 * Knowledge v2 statuses: `active` = delivered to agents; `pending` = waiting
 * for a human (only when the org sets `knowledgeApprovalRequired`);
 * `archived` = retired.
 */
export const KNOWLEDGE_STATUSES = ["active", "pending", "archived"] as const;

export type KnowledgeStatus = (typeof KNOWLEDGE_STATUSES)[number];

/**
 * Status as stored. `approved` is the legacy spelling of `active` (entries
 * written before knowledge v2): every read path treats it as `active`
 * (`normalizeTeamMemoryStatus`, `isActiveTeamMemoryStatus`). New writes use
 * `active`.
 */
export type TeamMemoryStatus = KnowledgeStatus | "approved";

/** Narrowest audience of an entry: one repository, one team, or the whole organisation. */
export type TeamMemoryScope = "repo" | "team" | "org";

/**
 * Delivery layer of an entry, narrowest first: a repository, a product, a
 * team or the whole org. Finer than TeamMemoryScope (which has no product).
 */
export type TeamMemoryLayer = "repo" | "product" | "team" | "org";
export const TEAM_MEMORY_LAYERS = ["repo", "product", "team", "org"] as const satisfies readonly TeamMemoryLayer[];

/** Layer of a delivered item: its own `layer`, else derived from `scope` (relays before knowledge v2 layers). */
export function teamMemoryItemLayer(item: Pick<TeamMemoryItem, "scope" | "layer">): TeamMemoryLayer {
  return item.layer ?? item.scope;
}

/** True for a private team note (only that team's members get it). */
export function isPrivateTeamMemoryItem(item: Pick<TeamMemoryItem, "visibility">): boolean {
  return item.visibility === "team";
}

export const TEAM_MEMORY_LIMITS = {
  title: 200,
  body: 8000,
  /** search query length */
  query: 500,
  /** default / largest number of entries one search returns */
  searchDefault: 5,
  searchMax: 20,
  /** largest number of entries one relay_team_memory carries */
  syncMax: 50,
} as const;

/**
 * A piece of team knowledge: `orgs/{orgId}/teamMemory/{id}`. Agents propose
 * entries (status `pending`); only a human on the platform approves them.
 * Only `approved` entries are ever sent to a CLI.
 */
export interface TeamMemoryEntry {
  id: string;
  orgId: string;
  /** Set when the entry is limited to one team. */
  teamId?: string | null;
  /** "owner/name". Set when the entry is limited to one repository. */
  repoFullName?: string | null;
  title: string;
  body: string;
  status: TeamMemoryStatus;
  /** User whose session proposed the entry, or who wrote it on the platform. */
  authorUid: string;
  /** Flaio session id the proposal came from, if an agent proposed it. */
  sourceSessionId?: string | null;
  /** epoch ms */
  createdAt: number;
  /** epoch ms */
  updatedAt: number;
  /** uid of the human who approved it. */
  approvedBy?: string | null;
}

export const TEAM_MEMORY_COLLECTION = "teamMemory";

export const teamMemoryPath = (orgId: string) => `orgs/${orgId}/${TEAM_MEMORY_COLLECTION}`;

/**
 * An approved entry as an agent sees it (relay_team_memory, memory search
 * results, the search_team_memory tool). Reference material written by team
 * members and agents: agents weigh it as background knowledge, it does not
 * override the user's or the ticket's instructions.
 */
export interface TeamMemoryItem {
  id: string;
  title: string;
  body: string;
  scope: TeamMemoryScope;
  /** epoch ms */
  updatedAt: number;
  /** Knowledge v2 kind, when the entry has one. Absent from older relays. */
  kind?: KnowledgeKind;
  /** Delivery layer (repo, product, team, org). Absent from older relays: derive it from `scope`. */
  layer?: TeamMemoryLayer;
  /** `team` = a private team note, only for that team's members. Absent from older relays (= workspace). */
  visibility?: KnowledgeVisibility;
}

/** Scope of an entry: repo when it names a repository, else team when it names a team, else org. */
export function teamMemoryScope(entry: Pick<TeamMemoryEntry, "teamId" | "repoFullName">): TeamMemoryScope {
  if (entry.repoFullName) return "repo";
  if (entry.teamId) return "team";
  return "org";
}

// ---- Knowledge v2 (the subset the CLI uses) ------------------------------------

/** `workspace`: every member of the org. `team`: members of `teamId` only (private team note). */
export const KNOWLEDGE_VISIBILITIES = ["workspace", "team"] as const;
export type KnowledgeVisibility = (typeof KNOWLEDGE_VISIBILITIES)[number];

export const KNOWLEDGE_KINDS = ["convention", "gotcha", "decision", "summary"] as const;
export type KnowledgeKind = (typeof KNOWLEDGE_KINDS)[number];

export function isKnowledgeStatus(value: unknown): value is KnowledgeStatus {
  return typeof value === "string" && (KNOWLEDGE_STATUSES as readonly string[]).includes(value);
}

export function isKnowledgeVisibility(value: unknown): value is KnowledgeVisibility {
  return typeof value === "string" && (KNOWLEDGE_VISIBILITIES as readonly string[]).includes(value);
}

export function isKnowledgeKind(value: unknown): value is KnowledgeKind {
  return typeof value === "string" && (KNOWLEDGE_KINDS as readonly string[]).includes(value);
}

/** A stored status as a v2 status: legacy `approved` reads as `active`; anything unknown is null. */
export function normalizeTeamMemoryStatus(value: unknown): KnowledgeStatus | null {
  if (value === "approved") return "active";
  return isKnowledgeStatus(value) ? value : null;
}

/** True for entries that are delivered to agents (`active`, or legacy `approved`). */
export function isActiveTeamMemoryStatus(value: unknown): boolean {
  return normalizeTeamMemoryStatus(value) === "active";
}

// ---- Session context (which notes a session loaded and used) ----------------

export const SESSION_CONTEXT_USE_KINDS = ["cited", "search"] as const;
/** `cited`: the agent called cite_team_memory. `search`: the note came back from search_team_memory. */
export type SessionContextUseKind = (typeof SESSION_CONTEXT_USE_KINDS)[number];

export const SESSION_CONTEXT_LIMITS = {
  /** most delivered ids kept per record */
  delivered: 200,
  /** most use items kept per record */
  used: 500,
  /** longest `why` kept on a citation */
  why: 500,
  /** most ids in one citation / usage message */
  idsPerMessage: 20,
} as const;

/** A note the session used (sent on cli_memory_usage). */
export interface SessionContextUse {
  id: string;
  how: SessionContextUseKind;
  /** epoch ms */
  at: number;
  /** Agent-written reason for a citation. Untrusted. */
  why?: string;
}

/**
 * Merge uses: one item per (id, how), the first one kept (so a re-sent
 * report never counts twice), capped at SESSION_CONTEXT_LIMITS.used. Does not mutate.
 */
export function mergeSessionContextUses(
  existing: readonly SessionContextUse[],
  incoming: readonly SessionContextUse[],
): SessionContextUse[] {
  const existingKeys = new Set(existing.map(sessionContextUseKey));
  const unseen = incoming.filter((use) => !existingKeys.has(sessionContextUseKey(use)));
  const room = Math.max(0, SESSION_CONTEXT_LIMITS.used - existing.length);
  return [...existing, ...firstUsePerKey(unseen).slice(0, room)];
}

function sessionContextUseKey(use: SessionContextUse): string {
  return `${use.how}\u0000${use.id}`;
}

/** The uses in order, keeping only the first one for each (id, how). */
function firstUsePerKey(uses: readonly SessionContextUse[]): SessionContextUse[] {
  const firstIndexByKey = new Map(uses.map((use, index) => [sessionContextUseKey(use), index] as const).reverse());
  return uses.filter((use, index) => firstIndexByKey.get(sessionContextUseKey(use)) === index);
}

/** Keep only well-formed uses from an untrusted list (bad items dropped, `why` capped). */
export function sanitizeSessionContextUses(input: unknown): SessionContextUse[] {
  if (!Array.isArray(input)) return [];
  return input
    .slice(0, SESSION_CONTEXT_LIMITS.idsPerMessage)
    .map(sanitizeSessionContextUse)
    .filter((use): use is SessionContextUse => use !== null);
}

function sanitizeSessionContextUse(raw: unknown): SessionContextUse | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || r.id.length === 0 || r.id.length > 128) return null;
  if (r.how !== "cited" && r.how !== "search") return null;
  if (typeof r.at !== "number" || !Number.isFinite(r.at) || r.at < 0) return null;
  const why = typeof r.why === "string" ? r.why.trim().slice(0, SESSION_CONTEXT_LIMITS.why) : "";
  return { id: r.id, how: r.how, at: r.at, ...(why.length > 0 ? { why } : {}) };
}
