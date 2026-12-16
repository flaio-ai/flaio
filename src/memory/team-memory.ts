// ---------------------------------------------------------------------------
// Team memory in the CLI (stream E)
//
// Team memory = knowledge notes members and agents added on the Flaio platform,
// delivered to agents so every teammate's agent, from any vendor, sees the
// same notes. This class is the CLI side of it:
//   - relay -> CLI: relay_team_memory (the active entries for a session's
//     detected repository; each message replaces the session's previous set),
//     relay_memory_search_result and relay_memory_propose_result;
//   - CLI -> relay: cli_memory_search and cli_memory_propose, answered by
//     requestId, with a timeout;
//   - what the search_team_memory, propose_memory and cite_team_memory tools
//     do (./memory-tools.ts registers them);
//   - which notes each session used: search hits (local and relay answers)
//     and citations, reported to the relay in batches as cli_memory_usage
//     (./usage-reporter.ts).
//
// Memory that arrives after a session has started (always the case for the
// first session in a repository: repo detection follows registration) is not
// pushed into the running agent and the session is not restarted. The agent
// reaches it through search_team_memory, which reads the delivered set first.
// ---------------------------------------------------------------------------

import {
  TEAM_MEMORY_LIMITS,
  type KnowledgeKind,
  type KnowledgeVisibility,
  type TeamMemoryItem,
  type TeamMemoryScope,
} from "../contracts/supervisor.js";
import type {
  CliMemoryProposeMsg,
  CliMemorySearchMsg,
  CliMemoryUsageMsg,
  RelayMemoryProposeResultMsg,
  RelayMemorySearchResultMsg,
  RelayTeamMemoryMsg,
} from "../relay/relay-protocol.js";
import { makeDebugLog } from "../connectors/debug.js";
import { TeamMemoryStore } from "./memory-store.js";
import { searchEntries } from "./memory-store.js";
import { MemoryRequestError, PendingRequests } from "./pending-requests.js";
import { MemoryUsageReporter, type UsageReporterDeps } from "./usage-reporter.js";
import type { ContextTrackerStore } from "./context-tracker.js";
import {
  CITE_NEEDS_SESSION_MESSAGE,
  MEMORY_DISABLED_MESSAGE,
  RELAY_NOT_CONNECTED_MESSAGE,
  proposeOutcome,
  splitCitedIds,
  type CiteResult,
  type ProposeOutcome,
} from "./team-memory-outcomes.js";

export {
  CITE_NEEDS_SESSION_MESSAGE,
  MEMORY_DISABLED_MESSAGE,
  PROPOSE_ACTIVE_MESSAGE,
  PROPOSE_PENDING_MESSAGE,
  PROPOSE_UNKNOWN_MESSAGE,
  RELAY_NOT_CONNECTED_MESSAGE,
  type CiteResult,
  type ProposeOutcome,
} from "./team-memory-outcomes.js";

const debugLog = makeDebugLog("memory");

/** How long a memory request waits for the relay. Shorter than the MCP bridge's own 30 s. */
export const MEMORY_REQUEST_TIMEOUT_MS = 15_000;

export type MemorySender = (msg: CliMemorySearchMsg | CliMemoryProposeMsg | CliMemoryUsageMsg) => void;

export interface TeamMemoryDeps {
  store?: TeamMemoryStore;
  /** config memory.enabled */
  isEnabled: () => boolean;
  isRelayConnected: () => boolean;
  /** Working directory of a live session; undefined when the session is gone. */
  getSessionCwd: (sessionId: string) => string | undefined;
  /** "owner/name" from repo detection, when the relay detected one for the session. */
  getDetectedRepo: (sessionId: string) => string | undefined;
  timeoutMs?: number;
  now?: () => number;
  newRequestId?: () => string;
  /** Timers and delay of the usage batches (tests). */
  usage?: Omit<UsageReporterDeps, "send" | "now">;
  /** What each session loaded and used, for the TUI. */
  tracker?: ContextTrackerStore;
}

export interface ProposeInput {
  title: string;
  body: string;
  scope: TeamMemoryScope;
  kind?: KnowledgeKind;
  visibility?: KnowledgeVisibility;
}

/** Who a tool call comes from. */
export interface MemoryCaller {
  /** Flaio session of the agent; null when the binding names none. */
  sessionId: string | null;
}

export class TeamMemory {
  readonly store: TeamMemoryStore;
  private readonly deps: TeamMemoryDeps;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly searches: PendingRequests<RelayMemorySearchResultMsg>;
  private readonly proposals: PendingRequests<RelayMemoryProposeResultMsg>;
  private sender: MemorySender | null = null;
  private readonly usage: MemoryUsageReporter;
  /** sessionId -> ids search_team_memory returned to it (citable besides the delivered set). Replaced, never changed in place. */
  private found: ReadonlyMap<string, ReadonlySet<string>> = new Map();

  constructor(deps: TeamMemoryDeps) {
    this.deps = deps;
    this.store = deps.store ?? new TeamMemoryStore();
    this.timeoutMs = deps.timeoutMs ?? MEMORY_REQUEST_TIMEOUT_MS;
    this.now = deps.now ?? Date.now;
    this.searches = new PendingRequests(deps.newRequestId);
    this.proposals = new PendingRequests(deps.newRequestId);
    this.usage = new MemoryUsageReporter({
      ...deps.usage,
      now: this.now,
      send: (msg) => {
        if (!this.canSend()) return false;
        this.send(msg);
        return true;
      },
    });
  }

  /** The relay client hands over its send function. */
  setSender(sender: MemorySender | null): void {
    this.sender = sender;
  }

  // ---- relay -> CLI ----------------------------------------------------------

  /** relay_team_memory: replace the set of the session. Ignored when memory is off or the session is gone. */
  handleTeamMemory(msg: RelayTeamMemoryMsg): void {
    if (!this.deps.isEnabled()) return;
    const cwd = this.deps.getSessionCwd(msg.sessionId);
    if (cwd === undefined) {
      debugLog(`team memory for unknown session ${msg.sessionId} dropped`);
      return;
    }
    this.store.setForSession(
      msg.sessionId,
      {
        orgId: msg.orgId,
        repoFullName: msg.repoFullName,
        entries: msg.entries.slice(0, TEAM_MEMORY_LIMITS.syncMax),
        receivedAt: this.now(),
      },
      cwd,
    );
    this.deps.tracker?.getState().addLoaded(msg.sessionId, msg.entries.slice(0, TEAM_MEMORY_LIMITS.syncMax));
    debugLog(`team memory for ${msg.sessionId}: ${msg.entries.length} entries (${msg.repoFullName})`);
  }

  /** relay_memory_search_result */
  handleSearchResult(msg: RelayMemorySearchResultMsg): void {
    if (!this.searches.settle(msg.requestId, msg)) debugLog(`search result ${msg.requestId} has no waiting request`);
  }

  /** relay_memory_propose_result */
  handleProposeResult(msg: RelayMemoryProposeResultMsg): void {
    if (!this.proposals.settle(msg.requestId, msg)) debugLog(`propose result ${msg.requestId} has no waiting request`);
  }

  /** The session closed: report what it used, then forget its delivered set. */
  sessionClosed(sessionId: string): void {
    this.usage.sessionClosed(sessionId);
    this.found = new Map([...this.found].filter(([id]) => id !== sessionId));
    this.store.clearSession(sessionId);
    this.deps.tracker?.getState().clearSession(sessionId);
  }

  /** The relay connection is up (again): send the usage that waited for it. */
  relayConnected(): void {
    this.usage.flush();
  }

  /** The relay connection went away: nothing will answer the open requests. */
  relayDisconnected(): void {
    this.searches.failAll(RELAY_NOT_CONNECTED_MESSAGE);
    this.proposals.failAll(RELAY_NOT_CONNECTED_MESSAGE);
  }

  /** Drop every delivered set and unsent usage (logout, memory switched off). */
  forgetAll(): void {
    this.store.clear();
    this.usage.clear();
    this.found = new Map();
    this.deps.tracker?.getState().clear();
  }

  /** Stop the usage timer (shutdown, tests). */
  dispose(): void {
    this.usage.dispose();
  }

  /** Uses waiting to be sent (tests, diagnostics). */
  pendingUsage(sessionId?: string): number {
    return this.usage.pendingCount(sessionId);
  }

  // ---- tools -------------------------------------------------------------------

  /**
   * search_team_memory. Answers from the set delivered for the session when
   * something in it matches. Otherwise asks the relay, which searches all the
   * approved entries the session may see. Without a relay connection: an empty
   * result when a set was delivered (it has no match), an error when not.
   */
  async search(caller: MemoryCaller, query: string, limit: number): Promise<TeamMemoryItem[]> {
    if (!this.deps.isEnabled()) throw new MemoryRequestError(MEMORY_DISABLED_MESSAGE);
    const delivered = caller.sessionId ? this.store.getForSession(caller.sessionId) : undefined;
    if (delivered) {
      const local = searchEntries(delivered.entries, query, limit);
      if (local.length > 0) return this.recordHits(caller, local);
    }
    if (!this.canSend()) {
      if (delivered) return [];
      throw new MemoryRequestError(RELAY_NOT_CONNECTED_MESSAGE);
    }

    const { requestId, promise } = this.searches.open(
      this.timeoutMs,
      `The Flaio platform did not answer the team memory search within ${Math.round(this.timeoutMs / 1000)} s`,
    );
    this.send({
      type: "cli_memory_search",
      requestId,
      sessionId: caller.sessionId,
      repoFullName: this.repoOf(caller.sessionId),
      query,
      limit,
    });
    const result = await promise;
    if (result.error !== null) throw new MemoryRequestError(`Team memory search failed: ${result.error}`);
    return this.recordHits(caller, result.entries.slice(0, limit));
  }

  /**
   * cite_team_memory: record that the session acted on these notes. Only ids
   * the session was delivered or found with search are recorded (an agent
   * cannot credit a note it never saw); the others come back as `unknown`.
   * Queued without the relay and sent when it connects.
   */
  cite(caller: MemoryCaller, ids: readonly string[], why: string): CiteResult {
    if (!this.deps.isEnabled()) throw new MemoryRequestError(MEMORY_DISABLED_MESSAGE);
    if (!caller.sessionId) throw new MemoryRequestError(CITE_NEEDS_SESSION_MESSAGE);
    const delivered = this.store.getForSession(caller.sessionId)?.entries.map((e) => e.id) ?? [];
    const known = new Set([...delivered, ...(this.found.get(caller.sessionId) ?? [])]);
    const { recorded, unknown } = splitCitedIds(ids, known);
    if (recorded.length > 0) {
      this.usage.record(caller.sessionId, recorded, "cited", why);
      this.deps.tracker?.getState().recordUse(caller.sessionId, recorded, "cited", { why });
    }
    debugLog(`cite_team_memory ${caller.sessionId}: ${recorded.length} recorded, ${unknown.length} unknown`);
    return { recorded, unknown };
  }

  /**
   * propose_memory: add a note. The platform stores it as active (live at
   * once) or, when the org requires approval, as pending; the outcome says which.
   */
  async propose(caller: MemoryCaller, proposal: ProposeInput): Promise<ProposeOutcome> {
    if (!this.deps.isEnabled()) throw new MemoryRequestError(MEMORY_DISABLED_MESSAGE);
    if (!this.canSend()) throw new MemoryRequestError(RELAY_NOT_CONNECTED_MESSAGE);

    const { requestId, promise } = this.proposals.open(
      this.timeoutMs,
      `The Flaio platform did not confirm the note within ${Math.round(this.timeoutMs / 1000)} s; it may or may not have been added`,
    );
    this.send({
      type: "cli_memory_propose",
      requestId,
      sessionId: caller.sessionId,
      repoFullName: this.repoOf(caller.sessionId),
      title: proposal.title,
      body: proposal.body,
      scope: proposal.scope,
      ...(proposal.kind ? { kind: proposal.kind } : {}),
      ...(proposal.visibility ? { visibility: proposal.visibility } : {}),
    });
    const result = await promise;
    if (result.error !== null || result.proposalId === null) {
      throw new MemoryRequestError(`The note was not added: ${result.error ?? "no id returned"}`);
    }
    return proposeOutcome(result.proposalId, result.status);
  }

  private canSend(): boolean {
    return this.sender !== null && this.deps.isRelayConnected();
  }

  /** Search hits count as used by the calling session; returns `entries` unchanged. */
  private recordHits(caller: MemoryCaller, entries: TeamMemoryItem[]): TeamMemoryItem[] {
    if (!caller.sessionId || entries.length === 0) return entries;
    const ids = entries.map((e) => e.id);
    const found = new Set([...(this.found.get(caller.sessionId) ?? []), ...ids]);
    this.found = new Map([...this.found, [caller.sessionId, found]]);
    this.usage.record(caller.sessionId, ids, "search");
    this.deps.tracker?.getState().recordUse(caller.sessionId, ids, "search", { items: entries });
    return entries;
  }

  private send(msg: CliMemorySearchMsg | CliMemoryProposeMsg | CliMemoryUsageMsg): void {
    this.sender?.(msg);
  }

  private repoOf(sessionId: string | null): string | null {
    if (!sessionId) return null;
    return this.store.getForSession(sessionId)?.repoFullName ?? this.deps.getDetectedRepo(sessionId) ?? null;
  }
}
