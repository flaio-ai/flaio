// ---------------------------------------------------------------------------
// The record of one observed session and the values around it: limits, the
// session key, and the dependencies of the registry (./observed-sessions.ts).
// ---------------------------------------------------------------------------

import { newSessionIdSuffix } from "../relay/relay-session-ids.js";
import type { AttentionResolution, SessionAttention } from "../contracts/live-sessions.js";
import type { TeamMemoryItem } from "../contracts/supervisor.js";
import type { HookAttentionContext } from "../agents/attention/hook-decision.js";
import type { ResolvedStatus } from "../agents/sideband/status-resolver.js";
import type { CliToRelayMsg } from "../relay/relay-protocol.js";
import type { TeammateAnswerPolicy } from "../relay/teammate-answers.js";
import type { TeamSharingSettings } from "../relay/team-sharing.js";
import type { HookConnection } from "./socket-server.js";
import type { TranscriptChunk, TranscriptMetadata } from "./transcript.js";

/** How long SessionStart waits for the relay's team notes of an unknown repository. */
export const SESSION_START_NOTES_WAIT_MS = 2_000;
/** Transcript reads are coalesced per session over this window. */
export const TRANSCRIPT_DEBOUNCE_MS = 300;
/** Ended session ids remembered so late events do not bring a session back. */
export const ENDED_MEMORY = 500;
/** Most sessions observed at once; the least recently active one is dropped beyond it. */
export const MAX_OBSERVED_SESSIONS = 200;
/** Directories whose team notes are cached for the next SessionStart. */
export const MAX_CACHED_NOTE_DIRS = 100;
/** A session without a pid (no liveness check possible) ends after this long without events. */
export const PIDLESS_IDLE_MS = 6 * 60 * 60_000;

export const CLAUDE_HOOKS: ReadonlySet<string> = new Set([
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionDenied",
  "Notification",
  "SubagentStart",
  "SubagentStop",
  "Stop",
  "StopFailure",
  "TaskCompleted",
  "PreCompact",
  "SessionEnd",
]);

/** Events after which the transcript has new lines worth forwarding. */
export const TRANSCRIPT_EVENTS: ReadonlySet<string> = new Set([
  "UserPromptSubmit",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "SubagentStop",
  "PreCompact",
]);

/** evicted: over MAX_OBSERVED_SESSIONS; idle: no pid and no events for PIDLESS_IDLE_MS. */
export type SessionEndReason = "session_end" | "process_gone" | "shutdown" | "evicted" | "idle";

export interface RepoInfo {
  orgId: string;
  repoFullName: string;
  /** K3: the org enabled automatic session summaries (sent with relay_repo_detected). */
  summariesEnabled: boolean;
}

/** What the summary step gets when an observed session ends. */
export interface EndedObservedSession {
  /** Flaio session id (the one registered with the relay). */
  sessionId: string;
  /** Claude session_id of the last conversation (after any /clear). */
  claudeSessionId: string;
  cwd: string;
  transcriptPath: string | null;
  startedAt: number;
  endedAt: number;
  reason: SessionEndReason;
  repo: RepoInfo | null;
  metadata: TranscriptMetadata;
}

export interface GitRemoteInfo {
  branch: string | null;
  remoteUrl: string | null;
}

export type Timer = (fn: () => void, ms: number) => { cancel(): void };

export interface ObservedSessionsDeps {
  /** Send to the relay; false when it is not connected (the message is dropped). */
  send(msg: CliToRelayMsg): boolean;
  /** The relay connection is authenticated. */
  relayReady(): boolean;
  now(): number;
  isAlive(pid: number): boolean;
  readTranscript(filePath: string, offset: number): Promise<TranscriptChunk>;
  gitInfo(cwd: string): Promise<GitRemoteInfo>;
  onSessionEnded?(session: EndedObservedSession): void;
  /** The user-scope flaio MCP server is registered (memory tools exist in these sessions). */
  toolsAvailable: boolean;
  runnerId?: () => string | undefined;
  /** Who this daemon is signed in as, and what the owner lets teammates answer. */
  answerPolicy(): TeammateAnswerPolicy;
  /** What teammates may do with these sessions, sent with each registration. */
  teamSharing(): TeamSharingSettings;
  /** New Flaio session id (default: "obs-" + a UUID). */
  newSessionId?(): string;
  log?(line: string): void;
  setTimer?: Timer;
}

/** What the attention and transcript steps need from the registry. */
export interface ObservedEnv {
  send(msg: CliToRelayMsg): void;
  now(): number;
  log(line: string): void;
  timer: Timer;
  readTranscript(filePath: string, offset: number): Promise<TranscriptChunk>;
  answerPolicy(): TeammateAnswerPolicy;
}

export interface OpenItem {
  attention: SessionAttention;
  ctx: HookAttentionContext;
  /** The waiting PermissionRequest hook (permission / choice). */
  conn: HookConnection | null;
  toolName?: string;
  toolInputKey?: string;
}

/** The live record of one observed session. Changed only through `patchSession`. */
export interface ObservedSession {
  /** Flaio session id. */
  readonly sessionId: string;
  /** Map key: pid + cwd, or the Claude session id without a pid. */
  readonly key: string;
  readonly claudeSessionId: string;
  readonly claudePid: number;
  readonly cwd: string;
  readonly transcriptPath: string | null;
  readonly entrypoint: string;
  readonly parentSessionId: string | null;
  readonly startedAt: number;
  readonly lastEventAt: number;
  readonly status: ResolvedStatus | null;
  readonly items: ReadonlyMap<string, OpenItem>;
  readonly waiter: HookConnection | null;
  readonly transcriptOffset: number;
  readonly transcriptFirstRead: boolean;
  readonly transcriptTimer: { cancel(): void } | null;
  readonly transcriptBusy: Promise<void> | null;
  readonly metadata: TranscriptMetadata;
  readonly repo: RepoInfo | null;
  readonly notes: TeamMemoryItem[] | null;
  /** How often the relay refused this session's id (another user holds it); it gets a fresh one each time. */
  readonly idRefusals: number;
  /** The relay's prompt text of `notes` (relay_team_memory `prompt`); null from older relays. */
  readonly notesPrompt: string | null;
  /** session_start hooks waiting for the notes. */
  readonly contextWaiters: ReadonlyArray<() => void>;
  /** Items that left the set since the last cli_session_attention. */
  readonly resolved: readonly AttentionResolution[];
}

/**
 * Update a session record in place. Hook connections and timers hold on to
 * the record, so it keeps its identity; this is the only place that writes it.
 */
/** A new Flaio id for an observed session: "obs-" and 128 random bits (the relay refuses ids others hold). */
export function newObservedSessionId(): string {
  return `obs-${newSessionIdSuffix()}`;
}

export function patchSession(session: ObservedSession, patch: Partial<ObservedSession>): void {
  // eslint-disable-next-line functional/immutable-data -- edge state: the live session record in the daemon's registry
  Object.assign(session, patch);
}

export interface NewSessionFields {
  sessionId: string;
  claudeSessionId: string;
  claudePid: number;
  cwd: string;
  transcriptPath: string | null;
  entrypoint: string;
  parentSessionId: string | null;
  now: number;
}

/** A fresh session record: nothing open, nothing read yet. */
export function newObservedSession(fields: NewSessionFields): ObservedSession {
  return {
    sessionId: fields.sessionId,
    key: sessionKey(fields.claudePid, fields.cwd, fields.claudeSessionId),
    claudeSessionId: fields.claudeSessionId,
    claudePid: fields.claudePid,
    cwd: fields.cwd,
    transcriptPath: fields.transcriptPath,
    entrypoint: fields.entrypoint,
    parentSessionId: fields.parentSessionId,
    startedAt: fields.now,
    lastEventAt: fields.now,
    status: null,
    items: new Map(),
    waiter: null,
    transcriptOffset: 0,
    transcriptFirstRead: true,
    transcriptTimer: null,
    transcriptBusy: null,
    metadata: {},
    repo: null,
    notes: null,
    idRefusals: 0,
    notesPrompt: null,
    contextWaiters: [],
    resolved: [],
  };
}

/** JSON of a value for equality checks; "" when it cannot be serialised. */
export function stableKey(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

export function defaultTimer(fn: () => void, ms: number): { cancel(): void } {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return { cancel: () => clearTimeout(t) };
}

/** One Flaio session per claude process (pid + cwd); the Claude session id without a pid. */
export function sessionKey(pid: number, cwd: string, claudeSessionId: string): string {
  return pid > 0 ? `pid:${pid}:${cwd}` : `sid:${claudeSessionId}`;
}

/**
 * K3 adds `sessionSummariesEnabled` to relay_repo_detected (absent = off).
 * Read it without depending on the schema version: top level or in settings.
 */
export function readSummariesEnabled(msg: object): boolean {
  const record = msg as Record<string, unknown>;
  if (record.sessionSummariesEnabled === true) return true;
  const settings = record.settings;
  return typeof settings === "object" && settings !== null && (settings as Record<string, unknown>).sessionSummariesEnabled === true;
}
