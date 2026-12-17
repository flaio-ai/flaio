// ---------------------------------------------------------------------------
// Messages round 3 added or changed: team memory proposals, attention, the orchestrator's plan, observed
// transcripts, memory usage, workspace streams, read-only watches and answers
// from the web. Re-exported by relay-protocol.ts, which joins them into the
// message unions.
// ---------------------------------------------------------------------------

import type { KnowledgeKind, KnowledgeVisibility, SessionContextUse, TeamMemoryScope } from "../contracts/supervisor.js";
import type {
  AttentionAnswer,
  AttentionResolution,
  ObservedSessionInfo,
  ObservedTranscriptEvent,
  OrchestratorPlan,
  SessionAttention,
} from "../contracts/live-sessions.js";
import type { RelaySessionInfo } from "./relay-protocol.js";

// Fields round 3 added to older messages (each older interface extends one)

/** RelaySessionInfo: owner, workspace and live work of a session. */
export interface RelaySessionLiveFields {
  /** Org of the detected repository (set by the relay). */
  orgId?: string;
  orgName?: string;
  repoFullName?: string;
  /** Uid of the session's owner (set by the relay). */
  ownerUid?: string;
  /**
   * Workspace the session belongs to (org repo match, else the CLI's current
   * workspace). Set by the relay; absent from older relays.
   */
  workspaceId?: string;
  /** Display name of the owner (from orgs/{o}/members). Set by the relay for workspace streams. */
  ownerName?: string;
  /** Open attention items (what the session needs from a person). Absent or empty: none. */
  attention?: SessionAttention[];
  /** Current plan of an orchestrator session. */
  plan?: OrchestratorPlan;
  /**
   * Set for kind "observed" (sessions Flaio did not start). SessionEnd is not
   * reliable for them (it does not fire when claude is killed), so the daemon
   * also reports status "ended" from its liveness check.
   */
  observed?: ObservedSessionInfo;
}

/** CliRegisterSessionMsg. */
export interface CliRegisterSessionLiveFields {
  /** Sent by the flaio daemon for kind "observed" sessions. */
  observed?: ObservedSessionInfo;
  /**
   * The CLI's current workspace (an org id; absent for the personal
   * workspace, as on cli_runner_register). The relay uses it only after
   * checking membership, and an org repo match for the session's cwd wins.
   */
  workspaceId?: string;
  /** The owner lets teammates answer with free text (default false: offered options only). */
  allowTeammateTextAnswers?: boolean;
  /** The owner lets teammates watch the terminal read-only (default true). */
  shareTerminalWithTeam?: boolean;
}

/** RelayViewerJoinedMsg and RelayViewerPublicKeyMsg. */
export interface ReadonlyViewerFlag {
  /**
   * True for a teammate watching with web_watch_session_readonly. The relay
   * drops all input from such a viewer; the CLI wraps the E2E key for it
   * (output only) and refuses its input too. Absent: the owner's own viewer.
   */
  readonly?: boolean;
}

/** RelayRepoDetectedMsg. */
export interface SessionSummariesFlag {
  /**
   * Round 3 (K3): the org of this repository turned session summaries on, so
   * the CLI asks the agent for a summary text when the session ends. Absent
   * (older relays) means off.
   */
  sessionSummariesEnabled?: boolean;
}

/** RelayWebAuthOkMsg: who the browser-like viewer is. */
export interface WebAuthOkFields {
  viewerId: string;
  uid: string;
}

// The round 3 members of each message union in relay-protocol.ts
export type CliToRelayLiveMsg = CliSessionAttentionMsg | CliOrchestratorPlanMsg | CliObservedTranscriptMsg | CliMemoryUsageMsg;
export type BrowserToRelayLiveMsg =
  | WebSubscribeWorkspaceMsg
  | WebUnsubscribeWorkspaceMsg
  | WebAnswerAttentionMsg
  | WebWatchSessionReadonlyMsg;
export type RelayToCliLiveMsg = RelaySessionRegisterRefusedMsg | RelayAnswerAttentionMsg;
export type RelayToBrowserLiveMsg =
  | RelayWorkspaceSessionsMsg
  | RelayWorkspaceSessionUpdateMsg
  | RelayAnswerAttentionResultMsg
  | RelaySessionTranscriptMsg;

// CLI / daemon -> Relay

/**
 * Add a team memory entry (propose_memory tool). The relay stores it as
 * `active` (live at once), or `pending` when the org requires approval.
 * Answered by relay_memory_propose_result with the same requestId.
 */
export interface CliMemoryProposeMsg {
  type: "cli_memory_propose";
  requestId: string;
  /** Flaio session the proposal comes from (TeamMemoryEntry.sourceSessionId). */
  sessionId: string | null;
  /** "owner/name" of the session's repository, when the CLI knows it. */
  repoFullName: string | null;
  /** Agent-written: the platform shows it as a proposal, never as approved text. */
  title: string;
  /** Agent-written, see title. */
  body: string;
  scope: TeamMemoryScope;
  /** Knowledge v2. Absent from older CLIs. */
  kind?: KnowledgeKind;
  /** Knowledge v2. Absent = workspace. */
  visibility?: KnowledgeVisibility;
}

/**
 * The open attention set of a session. Each message replaces the previous set
 * (send an empty list when nothing is pending any more).
 */
export interface CliSessionAttentionMsg {
  type: "cli_session_attention";
  sessionId: string;
  attention: SessionAttention[];
  /** Items that left the set since the last message, and why. Absent from older senders. */
  resolved?: AttentionResolution[];
}

/** An orchestrator's plan changed (work split, a step moved). Replaces the previous plan. */
export interface CliOrchestratorPlanMsg {
  type: "cli_orchestrator_plan";
  sessionId: string;
  plan: OrchestratorPlan;
}

/**
 * Conversation excerpts of an observed session (kind "observed"), for the
 * read-only view. Sent by the daemon in place of PTY output. Re-sends carry
 * the same event ids.
 */
export interface CliObservedTranscriptMsg {
  type: "cli_observed_transcript";
  sessionId: string;
  events: ObservedTranscriptEvent[];
}

/**
 * Team memory notes a session used: citations (cite_team_memory) and search
 * hits answered from the CLI's local set. The relay merges them into
 * SessionContextRecord.used.
 */
export interface CliMemoryUsageMsg {
  type: "cli_memory_usage";
  sessionId: string;
  uses: SessionContextUse[];
}

// Browser -> Relay. The TUI's Team view speaks these too, over its own
// browser-like socket (see src/relay/team/team-client.ts).

/**
 * Subscribe to every live session of a workspace (teammates' included). The
 * relay checks membership (session.viewTeam) and answers with
 * relay_workspace_sessions, then relay_workspace_session_update.
 */
export interface WebSubscribeWorkspaceMsg {
  type: "web_subscribe_workspace";
  workspaceId: string;
}

export interface WebUnsubscribeWorkspaceMsg {
  type: "web_unsubscribe_workspace";
  workspaceId: string;
}

/**
 * Answer an attention item of a session (own or, where allowed, a
 * teammate's). The relay routes it to the owning CLI or daemon as
 * relay_answer_attention and replies with relay_answer_attention_result.
 */
export interface WebAnswerAttentionMsg {
  type: "web_answer_attention";
  sessionId: string;
  requestId: string;
  answer: AttentionAnswer;
}

/**
 * Watch a teammate's session without control: PTY output (or the observed
 * transcript) only. Any input from this viewer is rejected by the relay.
 * Stop with web_unsubscribe.
 */
export interface WebWatchSessionReadonlyMsg {
  type: "web_watch_session_readonly";
  sessionId: string;
}

// Relay -> CLI

/** Reply to cli_memory_propose. */
export interface RelayMemoryProposeResultMsg {
  type: "relay_memory_propose_result";
  requestId: string;
  /** Id of the new TeamMemoryEntry; null on error. */
  proposalId: string | null;
  error: string | null;
  /**
   * Status the entry was stored with: `active` (agents get it at once) or
   * `pending` (the org requires approval). Null on error; absent from older relays.
   */
  status?: "active" | "pending" | null;
}

/** An answer to one of the session's attention items, from the web. */
export interface RelayAnswerAttentionMsg {
  type: "relay_answer_attention";
  sessionId: string;
  requestId: string;
  answer: AttentionAnswer;
  /** Who answered (for the TUI and audit). */
  answeredBy: { uid: string; name: string | null };
}

/**
 * cli_register_session refused: another user's session is registered under
 * this id on the relay. The relay never replaces it; this session stays local.
 */
export interface RelaySessionRegisterRefusedMsg {
  type: "relay_session_register_refused";
  sessionId: string;
  reason: "session_id_in_use";
}

// Relay -> Browser

/** Snapshot of a workspace's live sessions, the reply to web_subscribe_workspace. */
export interface RelayWorkspaceSessionsMsg {
  type: "relay_workspace_sessions";
  workspaceId: string;
  sessions: RelaySessionInfo[];
  /** Set (with sessions empty) when the subscription was refused, e.g. "not_member". */
  error?: string;
}

/** One change to a subscribed workspace: a session added or changed, or ended. */
export interface RelayWorkspaceSessionUpdateMsg {
  type: "relay_workspace_session_update";
  workspaceId: string;
  update: { op: "upsert"; session: RelaySessionInfo } | { op: "remove"; sessionId: string };
  /** Attention items resolved with this update (e.g. answered locally first). */
  resolved?: AttentionResolution[];
}

/** Reply to web_answer_attention. */
export interface RelayAnswerAttentionResultMsg {
  type: "relay_answer_attention_result";
  sessionId: string;
  requestId: string;
  ok: boolean;
  /** Set when not ok: "not_allowed", "unknown_request", "answered_local", "session_gone", ... */
  error: string | null;
}

/** Conversation excerpts of an observed session, for viewers watching it. */
export interface RelaySessionTranscriptMsg {
  type: "relay_session_transcript";
  sessionId: string;
  events: ObservedTranscriptEvent[];
}
