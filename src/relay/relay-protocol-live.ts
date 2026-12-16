// ---------------------------------------------------------------------------
// Live work messages (round 3): attention, the orchestrator's plan, observed
// transcripts, memory usage, workspace streams, read-only watches and answers
// from the web. Re-exported by relay-protocol.ts, which joins them into the
// message unions.
// ---------------------------------------------------------------------------

import type { SessionContextUse } from "../contracts/supervisor.js";
import type {
  AttentionAnswer,
  AttentionResolution,
  ObservedTranscriptEvent,
  OrchestratorPlan,
  SessionAttention,
} from "../contracts/live-sessions.js";
import type { RelaySessionInfo } from "./relay-protocol.js";

// CLI / daemon -> Relay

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
