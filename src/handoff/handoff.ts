// ---------------------------------------------------------------------------
// The handoff operation: build the source session's note, start a session of
// the target driver in the same directory with the note as its brief, and
// (optionally) stop the source.
//
// This file has no dependency on the app store or the relay: everything it
// touches comes in through HandoffDeps (./runtime.ts binds the real ones), so
// the guard rails are tested with fakes.
// ---------------------------------------------------------------------------

import { isSafeAgentArg, type AgentStatus, type BaseDriver } from "../agents/drivers/base-driver.js";
import type { HandoffNote } from "../contracts/handoff.js";
import type { SessionStarter } from "../contracts/supervisor.js";
import { buildHandoffBrief, buildHandoffSpawn, type HandoffSpawn } from "./brief.js";
import {
  buildHandoffNote,
  collectGitEvidence,
  type BuildNoteOptions,
  type BuiltHandoffNote,
  type HandoffSourceSession,
  type NoteRequestFailure,
} from "./note-builder.js";
import { renderHandoffNote, type HandoffNoteOrigin } from "./note-format.js";

export type HandoffRefusal =
  | "source_not_found"
  | "source_exited"
  | "source_is_orchestrator"
  | "source_waiting_permission"
  | "unknown_driver"
  | "driver_not_installed"
  | "invalid_model"
  | "handoff_in_progress"
  | "cancelled"
  | "start_failed";

/** Fixed texts: shown in the dialog and returned to the orchestrator. */
export const HANDOFF_REFUSAL_MESSAGES: Record<HandoffRefusal, string> = {
  source_not_found: "The session to hand off does not exist.",
  source_exited: "The session to hand off has already ended.",
  source_is_orchestrator: "The orchestrator session cannot be handed off.",
  source_waiting_permission: "The session is waiting for a permission decision. Answer it first, then hand off.",
  unknown_driver: "Unknown target agent.",
  driver_not_installed: "The target agent is not installed on this machine.",
  invalid_model: "The model name is not valid.",
  handoff_in_progress: "A handoff of this session is already running.",
  cancelled: "The handoff was cancelled.",
  start_failed: "The new session could not be started. The source session was left as it was.",
};

export class HandoffError extends Error {
  constructor(
    readonly code: HandoffRefusal,
    detail?: string,
  ) {
    super(detail ? `${HANDOFF_REFUSAL_MESSAGES[code]} (${detail})` : HANDOFF_REFUSAL_MESSAGES[code]);
    this.name = "HandoffError";
  }
}

export type HandoffWarning = "uncommitted_changes" | "machine_assembled" | "ticket_note_not_written";

export const HANDOFF_WARNING_MESSAGES: Record<HandoffWarning, string> = {
  uncommitted_changes: "The working tree has uncommitted changes. Both sessions share it.",
  machine_assembled: "The source agent did not write a note. Flaio assembled one from the terminal and git.",
  ticket_note_not_written: "The note could not be added to the ticket's progress file.",
};

export interface HandoffOptions {
  model?: string | null;
  /** End the source session once the new one runs. Default: leave it running and idle. */
  stopSource?: boolean;
  /** Make the new session the active tab. Default true. */
  focus?: boolean;
  signal?: AbortSignal;
  /** How long the source agent gets to write the note. */
  noteTimeoutMs?: number;
  /** What starts the new session, for its session summary. Default: the user (the TUI dialog). */
  startedBy?: SessionStarter;
  /** Passed to the note builder (tests shorten the polling). */
  note?: Pick<BuildNoteOptions, "pollMs" | "settleMs" | "submitDelayMs" | "nonce" | "createScreen" | "skipAgent">;
}

export interface HandoffResult {
  /** Flaio session id of the new session. */
  sessionId: string;
  note: HandoffNote;
  origin: HandoffNoteOrigin;
  fallbackReason: NoteRequestFailure | null;
  warnings: HandoffWarning[];
  sourceStopped: boolean;
}

export interface StartHandoffSession {
  driverName: string;
  cwd: string;
  cols: number;
  rows: number;
  spawn: HandoffSpawn;
  focus: boolean;
  /** What starts the session (absent = the user). */
  startedBy?: SessionStarter;
}

export interface HandoffDeps {
  getSession(sessionId: string): HandoffSourceSession | null;
  /** Status as the UI shows it (includes a pending permission the session itself does not know of). */
  getStatus(sessionId: string): AgentStatus | null;
  getModel(sessionId: string): string | null;
  getDriver(name: string): BaseDriver | undefined;
  isOrchestratorSession(sessionId: string): boolean;
  /** Ticket worktree of the session, when it runs a ticket; null otherwise. */
  getTicketWorktree(sessionId: string): string | null;
  appendTicketProgress(worktreePath: string, markdown: string): Promise<void>;
  /** Create and start the new session; resolves with its Flaio session id, rejects when it could not start. */
  startSession(request: StartHandoffSession): Promise<string>;
  stopSession(sessionId: string): void;
  buildNote?: (session: HandoffSourceSession, options: BuildNoteOptions) => Promise<BuiltHandoffNote>;
  isDirty?: (cwd: string) => Promise<boolean>;
}

// ---- handed-off record ---------------------------------------------------------
//
// Hook for the session summary (cli_session_summary, built elsewhere): a
// source session that a handoff stopped is recorded here just before it is
// closed, so whatever reports the session's end can give it the outcome
// "handed_off" instead of "stopped".

export interface HandoffRecord {
  sourceSessionId: string;
  targetSessionId: string;
  targetDriver: string;
  /** epoch ms */
  at: number;
}

const MAX_RECORDS = 200;
const records = new Map<string, HandoffRecord>();
const listeners = new Set<(record: HandoffRecord) => void>();

/** The handoff that ended `sessionId`, or null when it was not ended by a handoff. */
export function getHandoffRecord(sessionId: string): HandoffRecord | null {
  return records.get(sessionId) ?? null;
}

/** True when a handoff stopped the session: its summary outcome is "handed_off". */
export function wasHandedOff(sessionId: string): boolean {
  return records.has(sessionId);
}

/** Called just before a handed-off source session is closed. Returns the unsubscribe function. */
export function onSessionHandedOff(listener: (record: HandoffRecord) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function recordHandedOff(record: HandoffRecord): void {
  records.set(record.sourceSessionId, record);
  if (records.size > MAX_RECORDS) {
    const oldest = records.keys().next().value;
    if (oldest !== undefined) records.delete(oldest);
  }
  for (const listener of listeners) {
    try {
      listener(record);
    } catch {
      // A listener must not break the handoff.
    }
  }
}

/** Test helper. */
export function _clearHandoffRecords(): void {
  records.clear();
  listeners.clear();
}

// ---- guard rails ---------------------------------------------------------------

export interface HandoffPreflight {
  /** Why the handoff cannot start; null when it can. */
  refusal: HandoffRefusal | null;
  /** The working tree has uncommitted changes (a warning, not a refusal). */
  dirty: boolean;
  /** The agent can be asked for the note (it is waiting for input). */
  agentCanWriteNote: boolean;
}

/** Source sessions with a handoff under way. */
const inProgress = new Set<string>();

function checkSource(deps: HandoffDeps, sourceSessionId: string): { refusal: HandoffRefusal | null; session: HandoffSourceSession | null } {
  const session = deps.getSession(sourceSessionId);
  if (!session) return { refusal: "source_not_found", session: null };
  const status = deps.getStatus(sourceSessionId) ?? session.status;
  if (status === "exited" || session.status === "exited") return { refusal: "source_exited", session };
  if (deps.isOrchestratorSession(sourceSessionId)) return { refusal: "source_is_orchestrator", session };
  if (status === "waiting_permission" || session.status === "waiting_permission") return { refusal: "source_waiting_permission", session };
  if (inProgress.has(sourceSessionId)) return { refusal: "handoff_in_progress", session };
  return { refusal: null, session };
}

async function defaultIsDirty(cwd: string): Promise<boolean> {
  return (await collectGitEvidence(cwd)).dirty;
}

/** What the dialog shows before the user confirms: whether the source can be handed off, and the shared-tree warning. */
export async function preflightHandoff(deps: HandoffDeps, sourceSessionId: string): Promise<HandoffPreflight> {
  const { refusal, session } = checkSource(deps, sourceSessionId);
  if (refusal || !session) return { refusal, dirty: false, agentCanWriteNote: false };
  const dirty = await (deps.isDirty ?? defaultIsDirty)(session.cwd).catch(() => false);
  const status = deps.getStatus(sourceSessionId) ?? session.status;
  return { refusal: null, dirty, agentCanWriteNote: status === "waiting_input" };
}

/**
 * Hand the task of `sourceSessionId` to a new session of `driverName`.
 * Throws HandoffError when a guard rail refuses; nothing is typed into the
 * source and no session is started in that case.
 */
export async function runHandoff(
  deps: HandoffDeps,
  sourceSessionId: string,
  driverName: string,
  options: HandoffOptions = {},
): Promise<HandoffResult> {
  const { refusal, session } = checkSource(deps, sourceSessionId);
  if (refusal || !session) throw new HandoffError(refusal ?? "source_not_found");

  const driver = deps.getDriver(driverName);
  if (!driver) throw new HandoffError("unknown_driver");
  const model = options.model ?? null;
  if (model !== null && !isSafeAgentArg(model)) throw new HandoffError("invalid_model");
  if (!(await driver.checkInstalled().catch(() => false))) throw new HandoffError("driver_not_installed");
  if (options.signal?.aborted) throw new HandoffError("cancelled");
  // checkInstalled awaited: look again before claiming the source.
  if (inProgress.has(sourceSessionId)) throw new HandoffError("handoff_in_progress");

  inProgress.add(sourceSessionId);
  try {
    const built = await (deps.buildNote ?? buildHandoffNote)(session, {
      ...options.note,
      model: deps.getModel(sourceSessionId),
      getStatus: () => deps.getStatus(sourceSessionId),
      timeoutMs: options.noteTimeoutMs,
      signal: options.signal,
    });
    if (options.signal?.aborted) throw new HandoffError("cancelled");

    const warnings: HandoffWarning[] = [];
    if (built.evidence.dirty) warnings.push("uncommitted_changes");
    if (built.origin === "machine") warnings.push("machine_assembled");

    const ticketWorktree = deps.getTicketWorktree(sourceSessionId);
    if (ticketWorktree) {
      try {
        await deps.appendTicketProgress(ticketWorktree, `### Handoff to ${driver.name}\n\n${renderHandoffNote(built.note, built.origin)}`);
      } catch {
        warnings.push("ticket_note_not_written");
      }
    }

    const brief = buildHandoffBrief(built, driver);
    let sessionId: string;
    try {
      sessionId = await deps.startSession({
        driverName: driver.name,
        cwd: session.cwd,
        cols: session.cols,
        rows: session.rows,
        spawn: buildHandoffSpawn(brief, model),
        focus: options.focus ?? true,
        ...(options.startedBy ? { startedBy: options.startedBy } : {}),
      });
    } catch (err) {
      throw new HandoffError("start_failed", err instanceof Error ? err.message : String(err));
    }

    let sourceStopped = false;
    if (options.stopSource) {
      recordHandedOff({ sourceSessionId, targetSessionId: sessionId, targetDriver: driver.name, at: Date.now() });
      try {
        deps.stopSession(sourceSessionId);
        sourceStopped = true;
      } catch {
        // The new session runs; the source is left for the user to close.
        records.delete(sourceSessionId);
      }
    }

    return { sessionId, note: built.note, origin: built.origin, fallbackReason: built.fallbackReason, warnings, sourceStopped };
  } finally {
    inProgress.delete(sourceSessionId);
  }
}
