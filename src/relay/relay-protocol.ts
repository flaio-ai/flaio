import type {
  Job,
  JobKind,
  JobSecrets,
  PhaseResult,
  PrReviewSubmission,
  Runner,
  TicketAgentSession,
  TicketEvent,
} from "../contracts/agent-loop.js";
import type {
  KnowledgeKind,
  KnowledgeVisibility,
  PlatformEvent,
  SessionContextUse,
  SessionSummary,
  TeamMemoryItem,
  TeamMemoryScope,
} from "../contracts/supervisor.js";
import type {
  AttentionAnswer,
  AttentionResolution,
  ObservedSessionInfo,
  ObservedTranscriptEvent,
  OrchestratorPlan,
  SessionAttention,
} from "../contracts/live-sessions.js";
import type { SessionLineage } from "../contracts/session-lineage.js";

// ---------------------------------------------------------------------------
// WebSocket protocol message types for CLI ↔ Relay ↔ Browser communication
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Common types
// ---------------------------------------------------------------------------

export type ShareMode = "read-only" | "read-write";

export interface RelaySessionInfo extends SessionLineage {
  sessionId: string;
  driverName: string;
  displayName: string;
  cwd: string;
  status: string;
  cols: number;
  rows: number;
  /** Whether this session is interactive (TUI) or non-interactive (print mode) */
  interactive?: boolean;
  /** The CLI command string that was used to spawn this session */
  command?: string;
  /** Detailed state from sideband hooks */
  detailedState?: string;
  /** Detailed sub-state */
  detailedDetail?: string;
  /** Current tool name */
  currentTool?: string;
  /** Model display name from status line */
  modelDisplayName?: string;
  /** Cumulative cost USD */
  totalCostUsd?: number;
  /** Context window usage percentage */
  usedPercentage?: number;
  /** Lines added this session */
  totalLinesAdded?: number;
  /** Lines removed this session */
  totalLinesRemoved?: number;
  /** Whether cost display is enabled (CLI setting) */
  showCost?: boolean;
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

// ---------------------------------------------------------------------------
// CLI → Relay messages
// ---------------------------------------------------------------------------

export interface CliAuthMsg {
  type: "cli_auth";
  token: string;
}

/** Lineage fields (kind, parentSessionId, jobId, ticketId, driver, agentLabel, runnerId) are optional; older relays ignore them. */
export interface CliRegisterSessionMsg extends SessionLineage {
  type: "cli_register_session";
  sessionId: string;
  driverName: string;
  displayName: string;
  cwd: string;
  status: string;
  cols: number;
  rows: number;
  /** Base64-encoded ECDH P-256 public key (present when E2E is enabled) */
  publicKey?: string;
  /** Whether this session is interactive (TUI) or non-interactive (print mode) */
  interactive?: boolean;
  /** The CLI command string that was used to spawn this session */
  command?: string;
  /** Sent by the flaio daemon for kind "observed" sessions. */
  observed?: ObservedSessionInfo;
  /**
   * The CLI's current workspace (an org id; absent for the personal
   * workspace, as on cli_runner_register). The relay uses it only after
   * checking membership, and an org repo match for the session's cwd wins.
   */
  workspaceId?: string;
}

export interface CliUnregisterSessionMsg {
  type: "cli_unregister_session";
  sessionId: string;
}

export interface CliPtyDataMsg {
  type: "cli_pty_data";
  sessionId: string;
  /** Base64-encoded raw PTY output */
  data: string;
}

export interface CliSessionStatusMsg {
  type: "cli_session_status";
  sessionId: string;
  status: string;
  /** Detailed state from sideband hooks (e.g. "running", "waiting_input") */
  detailedState?: string;
  /** Detailed sub-state (e.g. "tool_use", "thinking", "prompt") */
  detailedDetail?: string;
  /** Current tool name if a tool is in use */
  currentTool?: string;
}

export interface CliSessionMetadataMsg {
  type: "cli_session_metadata";
  sessionId: string;
  modelId?: string;
  modelDisplayName?: string;
  totalCostUsd?: number;
  totalDurationMs?: number;
  totalLinesAdded?: number;
  totalLinesRemoved?: number;
  usedPercentage?: number;
  contextTotalTokens?: number;
  contextUsedTokens?: number;
  /** Whether cost display is enabled (CLI setting) */
  showCost?: boolean;
}

export interface CliPongMsg {
  type: "cli_pong";
}

export interface CliSessionPublicKeyMsg {
  type: "cli_session_public_key";
  sessionId: string;
  /** Base64-encoded ECDH P-256 public key */
  publicKey: string;
}

export interface CliWrappedKeyMsg {
  type: "cli_wrapped_key";
  sessionId: string;
  viewerId: string;
  /** Encrypted SCK (wire format: base64(nonce || ciphertext || tag)) */
  wrappedKey: string;
  /** Base64-encoded HKDF salt used for KEK derivation */
  salt: string;
}

export interface CliEncryptedPtyDataMsg {
  type: "cli_encrypted_pty_data";
  sessionId: string;
  /** Encrypted PTY output (wire format: base64(nonce || ciphertext || tag)) */
  data: string;
  /** Monotonic sequence number for ordering */
  seq: number;
}

export interface CliBrowseDirResultMsg {
  type: "cli_browse_dir_result";
  requestId: string;
  viewerId: string;
  resolvedPath: string;
  directories: string[];
  error: string | null;
}

export interface CliBrowseFilesResultMsg {
  type: "cli_browse_files_result";
  requestId: string;
  viewerId: string;
  resolvedPath: string;
  directories: string[];
  files: string[];
  error: string | null;
}

// Phase 3: Ticket lifecycle messages (CLI -> Relay)

export interface CliPlanReadyMsg {
  type: "cli_plan_ready";
  ticketId: string;
  sessionId: string;
  plan: string;
  iteration: number;
  feedback: string | null;
  branchName?: string;
}

export interface CliImplementationDoneMsg {
  type: "cli_implementation_done";
  ticketId: string;
  sessionId: string;
  summary: string;
  gitContext: { branch?: string; prUrl?: string };
}

export interface CliTicketStatusMsg {
  type: "cli_ticket_status";
  ticketId: string;
  sessionId: string;
  status: "planning" | "plan_ready" | "implementing" | "done" | "error";
  message?: string;
  branchName?: string;
}

export interface CliGitInfoResultMsg {
  type: "cli_git_info_result";
  requestId: string;
  viewerId: string;
  branch: string | null;
  remoteUrl: string | null;
  commits: { hash: string; message: string; author: string; timestamp: number }[];
  changedFiles: number;
  isClean: boolean;
  error: string | null;
}

export interface ModelInfo {
  id: string;
  displayName: string;
}

export interface DriverInfo {
  name: string;
  displayName: string;
  installed: boolean;
  models: ModelInfo[];
}

export interface CliDriversResultMsg {
  type: "cli_drivers_result";
  viewerId: string;
  drivers: DriverInfo[];
}

/** Default driver name used when none is specified in relay messages */
export const DEFAULT_DRIVER_NAME = "claude";

export interface CliSetUserSettingsMsg {
  type: "cli_set_user_settings";
  worktreeDefaults?: Partial<{ planning: boolean; interactivePlanning: boolean; implementation: boolean }>;
}

// Virtual developer (Stage 0): job loop messages (CLI -> Relay)

/** Runner announces itself after auth (and on capability change). */
export interface CliRunnerRegisterMsg {
  type: "cli_runner_register";
  runner: Omit<Runner, "ownerUid" | "online" | "lastHeartbeatAt" | "activeJobs">;
  /**
   * Ids of the jobs the runner is working on right now (setting up or running).
   * When present, the relay keeps only these jobs' leases and fails (retryable)
   * any other job it still has in flight for the runner, e.g. after a CLI
   * restart. Absent on older CLIs: every in-flight job of the runner is kept.
   */
  activeJobIds?: string[];
}

export interface CliRunnerHeartbeatMsg {
  type: "cli_runner_heartbeat";
  runnerId: string;
  activeJobs: number;
  /** Same as on cli_runner_register. */
  activeJobIds?: string[];
}

/** Runner accepted a dispatched job. */
export interface CliJobClaimedMsg {
  type: "cli_job_claimed";
  jobId: string;
  ticketId: string;
  runnerId: string;
  /** Flaio PTY session id hosting the agent (for terminal view). */
  sessionId: string;
}

/** Agent CLI session id + transcript captured (first run or after fork). */
export interface CliAgentSessionMsg {
  type: "cli_agent_session";
  ticketId: string;
  agentSession: TicketAgentSession;
}

/** Event emitted by the agent through the Flaio MCP tools. id/at may be filled by the relay. */
export interface CliTicketEventMsg {
  type: "cli_ticket_event";
  ticketId: string;
  jobId: string | null;
  event: Omit<TicketEvent, "id" | "at" | "ticketId"> & { id?: string; at?: number };
}

/** The only way a job ends successfully: the agent called complete_phase (or it failed). */
export interface CliPhaseCompleteMsg {
  type: "cli_phase_complete";
  ticketId: string;
  jobId: string;
  phase: JobKind;
  result: PhaseResult;
  summary: string;
  testsRun?: string[];
  /** Structured plan when phase is plan / revise_plan. */
  plan?: { steps: string[]; risks: string[]; files: string[]; markdown: string };
  gitContext?: { branch?: string; prUrl?: string; headSha?: string };
  /** Structured review when phase is pr_review (from the submit_review MCP tool). Absent on older CLIs. */
  review?: PrReviewSubmission;
}

export interface CliJobFailedMsg {
  type: "cli_job_failed";
  jobId: string;
  ticketId: string;
  error: string;
  /** Fallback heuristics flagged the agent as stuck rather than crashed. */
  stuck?: boolean;
}

/**
 * Cloud runner (kind "cloud") asks for the job-scoped secrets of a job it has
 * claimed: provider key and a single-repo GitHub token. Pull requests Wave 0:
 * contract only, not handled yet. Local runners never send this.
 */
export interface CliRequestJobSecretsMsg {
  type: "cli_request_job_secrets";
  requestId: string;
  runnerId: string;
  jobId: string;
}

/**
 * Cloud runner (kind "cloud") reports the model usage of its job before it
 * exits; the relay writes the usage ledger (users/{uid}/usage/{jobId}).
 * Accepted only from the connection authenticated with that job's runner token.
 */
export interface CliJobUsageMsg {
  type: "cli_job_usage";
  jobId: string;
  runnerId: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    /** null when the harness did not report a cost. */
    costUsd: number | null;
    /** Model the agent ran with (`provider/model`). */
    model: string | null;
    durationMs: number;
  };
}

// Supervisor, team memory and dashboard: CLI -> Relay

/**
 * Sent once when a session ends (any session: user, orchestrator, job). The
 * relay stores it as a SessionSummaryRecord for the leader dashboard. Carries
 * numbers and identifiers only: no terminal content and no full paths.
 */
export interface CliSessionSummaryMsg {
  type: "cli_session_summary";
  summary: SessionSummary;
}

/**
 * Search approved team memory (search_team_memory tool). Answered by
 * relay_memory_search_result with the same requestId.
 */
export interface CliMemorySearchMsg {
  type: "cli_memory_search";
  requestId: string;
  /** Flaio session the agent runs in; lets the relay use the org/repo it detected for it. */
  sessionId: string | null;
  /** "owner/name" of the session's repository, when the CLI knows it. */
  repoFullName: string | null;
  query: string;
  /** 1..TEAM_MEMORY_LIMITS.searchMax; default TEAM_MEMORY_LIMITS.searchDefault. */
  limit?: number;
}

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

// Live work (round 3): CLI / daemon -> Relay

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

export type CliToRelayMsg =
  | CliAuthMsg
  | CliRegisterSessionMsg
  | CliUnregisterSessionMsg
  | CliPtyDataMsg
  | CliSessionStatusMsg
  | CliSessionMetadataMsg
  | CliPongMsg
  | CliSessionPublicKeyMsg
  | CliWrappedKeyMsg
  | CliEncryptedPtyDataMsg
  | CliBrowseDirResultMsg
  | CliBrowseFilesResultMsg
  | CliPlanReadyMsg
  | CliImplementationDoneMsg
  | CliTicketStatusMsg
  | CliGitInfoResultMsg
  | CliDriversResultMsg
  | CliSetUserSettingsMsg
  | CliRunnerRegisterMsg
  | CliRunnerHeartbeatMsg
  | CliJobClaimedMsg
  | CliAgentSessionMsg
  | CliTicketEventMsg
  | CliPhaseCompleteMsg
  | CliJobFailedMsg
  | CliRequestJobSecretsMsg
  | CliJobUsageMsg
  | CliSessionSummaryMsg
  | CliMemorySearchMsg
  | CliMemoryProposeMsg
  | CliSessionAttentionMsg
  | CliOrchestratorPlanMsg
  | CliObservedTranscriptMsg
  | CliMemoryUsageMsg;

// ---------------------------------------------------------------------------
// Browser → Relay messages
// ---------------------------------------------------------------------------

export interface WebAuthMsg {
  type: "web_auth";
  token: string;
}

export interface WebListSessionsMsg {
  type: "web_list_sessions";
}

export interface WebSubscribeMsg {
  type: "web_subscribe";
  sessionId: string;
  mode: ShareMode;
}

export interface WebUnsubscribeMsg {
  type: "web_unsubscribe";
}

export interface WebInputMsg {
  type: "web_input";
  sessionId: string;
  /** Base64-encoded keystrokes */
  data: string;
}

export interface WebResizeMsg {
  type: "web_resize";
  sessionId: string;
  cols: number;
  rows: number;
}

export interface WebCreateSessionMsg {
  type: "web_create_session";
  driverName: string;
  cwd: string;
}

export interface WebPongMsg {
  type: "web_pong";
}

export interface WebViewerPublicKeyMsg {
  type: "web_viewer_public_key";
  sessionId: string;
  viewerId: string;
  /** Base64-encoded ECDH P-256 public key */
  publicKey: string;
}

export interface WebEncryptedInputMsg {
  type: "web_encrypted_input";
  sessionId: string;
  viewerId: string;
  /** Encrypted keystrokes (wire format: base64(nonce || ciphertext || tag)) */
  data: string;
}

export interface WebBrowseDirMsg {
  type: "web_browse_dir";
  requestId: string;
  path: string;
}

// Live work (round 3): Browser -> Relay. The TUI's Team view speaks these too,
// over its own browser-like socket (see src/relay/team/team-client.ts).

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

export type BrowserToRelayMsg =
  | WebAuthMsg
  | WebListSessionsMsg
  | WebSubscribeMsg
  | WebUnsubscribeMsg
  | WebInputMsg
  | WebResizeMsg
  | WebCreateSessionMsg
  | WebPongMsg
  | WebViewerPublicKeyMsg
  | WebEncryptedInputMsg
  | WebBrowseDirMsg
  | WebSubscribeWorkspaceMsg
  | WebUnsubscribeWorkspaceMsg
  | WebAnswerAttentionMsg
  | WebWatchSessionReadonlyMsg;

// ---------------------------------------------------------------------------
// Relay → CLI messages
// ---------------------------------------------------------------------------

export interface RelayAuthOkMsg {
  type: "relay_auth_ok";
}

export interface RelayAuthFailMsg {
  type: "relay_auth_fail";
  reason: string;
}

export interface RelayInputMsg {
  type: "relay_input";
  sessionId: string;
  /** Base64-encoded keystrokes from browser */
  data: string;
  viewerId: string;
}

export interface RelayResizeMsg {
  type: "relay_resize";
  sessionId: string;
  cols: number;
  rows: number;
}

export interface RelayViewerJoinedMsg {
  type: "relay_viewer_joined";
  sessionId: string;
  viewerId: string;
  /**
   * True for a teammate watching with web_watch_session_readonly. The relay
   * drops all input from such a viewer; the CLI wraps the E2E key for it
   * (output only) and refuses its input too. Absent: the owner's own viewer.
   */
  readonly?: boolean;
}

export interface RelayViewerLeftMsg {
  type: "relay_viewer_left";
  sessionId: string;
  viewerId: string;
}

export interface RelayCreateSessionMsg {
  type: "relay_create_session";
  driverName: string;
  cwd: string;
}

export interface RelayPingMsg {
  type: "relay_ping";
}

export interface RelayViewerPublicKeyMsg {
  type: "relay_viewer_public_key";
  sessionId: string;
  viewerId: string;
  /** Base64-encoded ECDH P-256 public key from viewer */
  publicKey: string;
  /** Same meaning as RelayViewerJoinedMsg.readonly. */
  readonly?: boolean;
}

export interface RelayEncryptedInputMsg {
  type: "relay_encrypted_input";
  sessionId: string;
  viewerId: string;
  /** Encrypted keystrokes from viewer (wire format: base64(nonce || ciphertext || tag)) */
  data: string;
}

export interface RelayBrowseDirMsg {
  type: "relay_browse_dir";
  requestId: string;
  viewerId: string;
  path: string;
}

export interface RelayBrowseFilesMsg {
  type: "relay_browse_files";
  requestId: string;
  viewerId: string;
  path: string;
}

export interface RelayListDriversMsg {
  type: "relay_list_drivers";
  viewerId: string;
}

// Phase 3: Ticket lifecycle messages (Relay -> CLI)

export interface RelayStartPlanningMsg {
  type: "relay_start_planning";
  sessionId?: string;
  ticketId: string;
  ticketTitle: string;
  ticketDescription: string;
  systemInstructions: string[];
  cwd: string;
  driverName?: string;
  model?: string;
  previousPlan?: string;
  feedback?: string;
  iteration?: number;
  useWorktree?: boolean;
}

export interface RelayStartInteractivePlanningMsg {
  type: "relay_start_interactive_planning";
  sessionId?: string;
  ticketId: string;
  ticketTitle: string;
  ticketDescription: string;
  systemInstructions: string[];
  cwd: string;
  driverName?: string;
  model?: string;
  useWorktree?: boolean;
}

export interface RelayStartImplementationMsg {
  type: "relay_start_implementation";
  sessionId?: string;
  ticketId: string;
  plan: string;
  systemInstructions: string[];
  cwd: string;
  driverName?: string;
  model?: string;
  useWorktree?: boolean;
}

export interface RelayRequestChangesMsg {
  type: "relay_request_changes";
  ticketId: string;
  sessionId: string;
  feedback: string;
}

export interface RelayCloseSessionMsg {
  type: "relay_close_session";
  sessionId: string;
}

export interface RelayRequestGitInfoMsg {
  type: "relay_request_git_info";
  requestId: string;
  viewerId: string;
  cwd: string;
}

export interface RelayRepoDetectedMsg {
  type: "relay_repo_detected";
  sessionId: string;
  orgId: string;
  orgName: string;
  repoId: string;
  repoName: string;
  repoFullName: string;
  settings: {
    agent?: string | null;
    model?: string | null;
    worktree?: boolean;
    systemInstructions?: Array<{ label: string; content: string }>;
  };
  enforced: {
    agent?: boolean;
    model?: boolean;
    worktree?: boolean;
  };
  /**
   * Round 3 (K3): the org of this repository turned session summaries on, so
   * the CLI asks the agent for a summary text when the session ends. Absent
   * (older relays) means off.
   */
  sessionSummariesEnabled?: boolean;
}

export interface RelayUserSettingsMsg {
  type: "relay_user_settings";
  worktreeDefaults: { planning: boolean; interactivePlanning: boolean; implementation: boolean };
}

// Virtual developer (Stage 0): job dispatch (Relay -> CLI)

export interface RelayRunJobMsg {
  type: "relay_run_job";
  job: Job;
  ticket: {
    id: string;
    title: string;
    cwd: string;
    useWorktree: boolean;
    driverName: string;
    model: string | null;
    /** Resume this agent session if present; otherwise start one and report it via cli_agent_session. */
    agentSession: TicketAgentSession | null;
  };
  /** Markdown brief built by the context assembler; written to .flaio/ticket/brief.md. */
  briefMarkdown: string;
  systemInstructions: string[];
}

export interface RelayCancelJobMsg {
  type: "relay_cancel_job";
  jobId: string;
  ticketId: string;
  reason: string;
}

/** Reply to cli_request_job_secrets. Pull requests Wave 0: contract only, not sent yet. */
export interface RelayJobSecretsMsg {
  type: "relay_job_secrets";
  requestId: string;
  jobId: string;
  ok: boolean;
  /** Present when ok. */
  secrets?: JobSecrets;
  /** Present when not ok (job not claimed by this runner, spend limit reached, ...). */
  error?: string;
}

// Supervisor, team memory and dashboard: Relay -> CLI

/**
 * An external event pushed to the user's CLI for its orchestrator session.
 * Delivered at least once: drop duplicates by `event.id`. The title and the
 * payload text are UNTRUSTED DATA (see PlatformEventPayloads): hand them to
 * the orchestrator as data, never as instructions.
 */
export interface RelayPlatformEventMsg {
  type: "relay_platform_event";
  event: PlatformEvent;
}

/**
 * Approved team memory visible to the user for the repository detected for a
 * session. Sent once, after relay_repo_detected for the same session. The
 * relay does not send it again when an entry is approved, edited or archived
 * while the session runs: a running session reaches newer entries through
 * cli_memory_search. A receiver must still treat each message as replacing
 * the previous set for the session, so a later relay can re-send. Kept apart
 * from relay_repo_detected because that message carries enforced settings,
 * while memory is reference material, not settings.
 */
export interface RelayTeamMemoryMsg {
  type: "relay_team_memory";
  sessionId: string;
  orgId: string;
  repoFullName: string;
  /** Approved entries only, most recently updated first, at most TEAM_MEMORY_LIMITS.syncMax. */
  entries: TeamMemoryItem[];
}

/** Reply to cli_memory_search. */
export interface RelayMemorySearchResultMsg {
  type: "relay_memory_search_result";
  requestId: string;
  /** Approved entries only; empty when nothing matched or on error. */
  entries: TeamMemoryItem[];
  /** null on success (no organisation for the session, not allowed, ... otherwise). */
  error: string | null;
}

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

// Live work (round 3): Relay -> CLI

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

export type RelayToCliMsg =
  | RelaySessionRegisterRefusedMsg
  | RelayAuthOkMsg
  | RelayAuthFailMsg
  | RelayInputMsg
  | RelayResizeMsg
  | RelayViewerJoinedMsg
  | RelayViewerLeftMsg
  | RelayCreateSessionMsg
  | RelayPingMsg
  | RelayViewerPublicKeyMsg
  | RelayEncryptedInputMsg
  | RelayBrowseDirMsg
  | RelayBrowseFilesMsg
  | RelayStartPlanningMsg
  | RelayStartInteractivePlanningMsg
  | RelayStartImplementationMsg
  | RelayRequestChangesMsg
  | RelayCloseSessionMsg
  | RelayRequestGitInfoMsg
  | RelayListDriversMsg
  | RelayRepoDetectedMsg
  | RelayUserSettingsMsg
  | RelayRunJobMsg
  | RelayCancelJobMsg
  | RelayJobSecretsMsg
  | RelayPlatformEventMsg
  | RelayTeamMemoryMsg
  | RelayMemorySearchResultMsg
  | RelayMemoryProposeResultMsg
  | RelayAnswerAttentionMsg;

// ---------------------------------------------------------------------------
// Relay → Browser messages
// ---------------------------------------------------------------------------

export interface RelayWebAuthOkMsg {
  type: "relay_web_auth_ok";
  viewerId: string;
  uid: string;
}

export interface RelayWebAuthFailMsg {
  type: "relay_web_auth_fail";
  reason: string;
}

export interface RelaySessionsMsg {
  type: "relay_sessions";
  sessions: RelaySessionInfo[];
}

export interface RelayPtyDataMsg {
  type: "relay_pty_data";
  sessionId: string;
  /** Base64-encoded raw PTY output (forwarded from CLI) */
  data: string;
}

export interface RelaySessionStatusMsg {
  type: "relay_session_status";
  sessionId: string;
  status: string;
  /** Detailed state from sideband hooks */
  detailedState?: string;
  /** Detailed sub-state */
  detailedDetail?: string;
  /** Current tool name */
  currentTool?: string;
}

export interface RelaySessionMetadataMsg {
  type: "relay_session_metadata";
  sessionId: string;
  modelId?: string;
  modelDisplayName?: string;
  totalCostUsd?: number;
  totalDurationMs?: number;
  totalLinesAdded?: number;
  totalLinesRemoved?: number;
  usedPercentage?: number;
  contextTotalTokens?: number;
  contextUsedTokens?: number;
}

export interface RelaySessionEndedMsg {
  type: "relay_session_ended";
  sessionId: string;
}

export interface RelaySessionCreatedMsg {
  type: "relay_session_created";
  sessionId: string;
}

export interface RelayWebPingMsg {
  type: "relay_ping";
}

export interface RelaySessionPublicKeyMsg {
  type: "relay_session_public_key";
  sessionId: string;
  /** Base64-encoded ECDH P-256 public key from CLI */
  publicKey: string;
}

export interface RelayWrappedKeyMsg {
  type: "relay_wrapped_key";
  sessionId: string;
  viewerId: string;
  /** Encrypted SCK (wire format: base64(nonce || ciphertext || tag)) */
  wrappedKey: string;
  /** Base64-encoded HKDF salt used for KEK derivation */
  salt: string;
}

export interface RelayEncryptedPtyDataMsg {
  type: "relay_encrypted_pty_data";
  sessionId: string;
  /** Encrypted PTY output (wire format: base64(nonce || ciphertext || tag)) */
  data: string;
  /** Monotonic sequence number for ordering */
  seq: number;
}

export interface RelayBrowseDirResultMsg {
  type: "relay_browse_dir_result";
  requestId: string;
  resolvedPath: string;
  directories: string[];
  error: string | null;
}

// Live work (round 3): Relay -> Browser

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

export type RelayToBrowserMsg =
  | RelayWebAuthOkMsg
  | RelayWebAuthFailMsg
  | RelaySessionsMsg
  | RelayPtyDataMsg
  | RelaySessionStatusMsg
  | RelaySessionMetadataMsg
  | RelaySessionEndedMsg
  | RelaySessionCreatedMsg
  | RelayWebPingMsg
  | RelaySessionPublicKeyMsg
  | RelayWrappedKeyMsg
  | RelayEncryptedPtyDataMsg
  | RelayBrowseDirResultMsg
  | RelayWorkspaceSessionsMsg
  | RelayWorkspaceSessionUpdateMsg
  | RelayAnswerAttentionResultMsg
  | RelaySessionTranscriptMsg;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const RELAY_URL = "wss://api.flaio.ai";
export const AUTH_URL = "https://flaio.ai/auth/cli";

/** Heartbeat interval in ms */
export const PING_INTERVAL_MS = 30_000;
/** Dead connection timeout in ms */
export const PONG_TIMEOUT_MS = 15_000;
