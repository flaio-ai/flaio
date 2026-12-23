// MIRROR of flaio-app packages/shared/src/knowledge.ts — keep the two in sync.
// ---------------------------------------------------------------------------
// Team memory (entries, delivered items, layers), knowledge v2 (statuses,
// kinds, visibility: the subset the CLI uses) and the session context contracts (which notes a session loaded and used).
// Re-exported from ./supervisor.ts.
// ---------------------------------------------------------------------------

// ---- Team memory -----------------------------------------------------------

/**
 * Status as stored. `approved` is the legacy spelling of `active` (entries
 * written before knowledge v2): every read path treats it as `active`
 * (`normalizeTeamMemoryStatus`, `isActiveTeamMemoryStatus`). New writes use
 * `active`.
 */
export type TeamMemoryStatus = KnowledgeStatus | "approved";

/** Narrowest audience of an entry: one repository, one team, or the whole organisation. */
export type TeamMemoryScope = "repo" | "team" | "org";

export type ProposalScope = TeamMemoryScope | "product";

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
  /** uid of the member who wrote it. Absent from older relays. */
  authorUid?: string;
  /** Display name of that member, when the relay knows it. */
  authorName?: string;
  /** uid of the last member who edited it, when that is not the author. */
  editedByUid?: string;
  /** Display name of that member, when the relay knows it. */
  editedByName?: string;
  /** Someone other than the author edited it (marked on session summaries). */
  editedByOthers?: boolean;
}

/** Scope of an entry: repo when it names a repository, else team when it names a team, else org. */
export function teamMemoryScope(entry: Pick<TeamMemoryEntry, "teamId" | "repoFullName">): TeamMemoryScope {
  if (entry.repoFullName) return "repo";
  if (entry.teamId) return "team";
  return "org";
}

/**
 * Knowledge v2 statuses: `active` = delivered to agents; `pending` = waiting
 * for a human (only when the org sets `knowledgeApprovalRequired`);
 * `archived` = retired.
 */
export const KNOWLEDGE_STATUSES = ["active", "pending", "archived"] as const;

export type KnowledgeStatus = (typeof KNOWLEDGE_STATUSES)[number];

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
