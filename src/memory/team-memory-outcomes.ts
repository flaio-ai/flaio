// ---------------------------------------------------------------------------
// What the team memory tools answer the agent: the messages, the outcome of
// propose_memory and the split of a citation into recorded and unknown ids.
// Pure; ./team-memory.ts does the I/O and re-exports these names.
// ---------------------------------------------------------------------------

import type { KnowledgeKind, KnowledgeVisibility, ProposalScope } from "../contracts/supervisor.js";
import type { RelayMemoryProposeResultMsg } from "../relay/relay-protocol.js";

export const MEMORY_DISABLED_MESSAGE =
  "Team memory is switched off in this Flaio CLI (memory.enabled is false in the settings)";
export const RELAY_NOT_CONNECTED_MESSAGE =
  "Team memory is not reachable: the Flaio CLI is not connected to the Flaio platform (log in and enable the relay)";

export const CITE_NEEDS_SESSION_MESSAGE =
  "cite_team_memory needs a Flaio session: this agent is not running in one, so there is nothing to record the citation on";

export const PROPOSE_ACTIVE_MESSAGE =
  "Added: the note is live, and the team's agents get it from now on (running sessions within seconds).";
export const PROPOSE_PENDING_MESSAGE =
  "Added as pending: this organisation requires approval, so agents get the note once a teammate approves it on the Flaio platform.";
export const PROPOSE_UNKNOWN_MESSAGE =
  "Added. The note is live at once, unless this organisation requires approval: then a teammate approves it first.";

const SCOPE_ERROR_WITHOUT_PRODUCT = 'scope must be "repo", "team" or "org".';

export const PRODUCT_SCOPE_UNSUPPORTED_MESSAGE =
  'this Flaio platform does not take product notes yet. Use scope "repo" instead; do not retry scope "product".';

export function proposeFailureReason(scope: ProposalScope, error: string | null): string {
  if (scope === "product" && error === SCOPE_ERROR_WITHOUT_PRODUCT) return PRODUCT_SCOPE_UNSUPPORTED_MESSAGE;
  return error ?? "no id returned";
}

/** What propose_memory added. */
export interface ProposeOutcome {
  proposalId: string;
  /** `unknown`: the platform predates the status field. */
  status: "active" | "pending" | "unknown";
  /** One sentence for the agent. */
  message: string;
}

/** Who a tool call comes from. */
export interface MemoryCaller {
  /** Flaio session of the agent; null when the binding names none. */
  sessionId: string | null;
}

export interface ProposeInput {
  title: string;
  body: string;
  scope: ProposalScope;
  kind?: KnowledgeKind;
  visibility?: KnowledgeVisibility;
}

/** What cite_team_memory recorded. */
export interface CiteResult {
  recorded: string[];
  unknown: string[];
}

/** The outcome of a stored note, from the status the relay reported (absent from older relays). */
export function proposeOutcome(proposalId: string, status: RelayMemoryProposeResultMsg["status"]): ProposeOutcome {
  if (status === "active") return { proposalId, status: "active", message: PROPOSE_ACTIVE_MESSAGE };
  if (status === "pending") return { proposalId, status: "pending", message: PROPOSE_PENDING_MESSAGE };
  return { proposalId, status: "unknown", message: PROPOSE_UNKNOWN_MESSAGE };
}

/** Cited ids, each once in first-seen order: the ones in `known` are recorded, the rest unknown. */
export function splitCitedIds(ids: readonly string[], known: ReadonlySet<string>): CiteResult {
  const unique = [...new Set(ids)];
  return { recorded: unique.filter((id) => known.has(id)), unknown: unique.filter((id) => !known.has(id)) };
}
