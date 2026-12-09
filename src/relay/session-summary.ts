// ---------------------------------------------------------------------------
// Session summaries (stream G): one cli_session_summary per ended session, so
// a team dashboard can show what agents delivered.
//
// A summary carries identifiers and numbers only: no prompt, no file names, no
// terminal content, and the last segment of the working directory instead of
// its path. It is sent only when all three hold:
//   - the relay is connected,
//   - the relay detected the session's repository as belonging to an
//     organisation (relay_repo_detected arrived for the session),
//   - config `relay.sendSessionSummaries` is on (default true).
// The platform applies its own organisation-level gate on top.
//
// Why this module keeps its own notes instead of reading everything when the
// session goes away: by then it is gone. A PTY exit runs appStore's exit
// listener first, which closes the session; kill() drops the session metadata
// and every listener, and connector-store clears the detected repository
// (clearSessionState) before later store subscribers run. So the reporter
// reads the ended session from the PREVIOUS store state (which still has the
// exit code, model, cost and line counts) and remembers the detected
// repository and the ticket while the session is alive.
//
// Nothing is queued: a session that ends while the relay is disconnected has
// no summary.
// ---------------------------------------------------------------------------

import path from "node:path";
import type { SessionOutcome, SessionSummary } from "../contracts/supervisor.js";
import { appStore, type AppState, type SessionState } from "../store/app-store.js";
import { settingsStore } from "../store/settings-store.js";
import { makeDebugLog } from "../connectors/debug.js";
import type { CliSessionSummaryMsg } from "./relay-protocol.js";
import { relayStore, type RelayState } from "./relay-store.js";
import { ticketTracker } from "./ticket-tracker.js";

const debugLog = makeDebugLog("relay");

/** The fields of an ended session a summary is built from (a SessionState of the app store). */
export type EndedSession = Pick<
  SessionState,
  | "id"
  | "driverName"
  | "cwd"
  | "modelId"
  | "totalCostUsd"
  | "totalLinesAdded"
  | "totalLinesRemoved"
  | "exitCode"
  | "exitSignal"
  | "startedBy"
  | "startedAt"
>;

/** What the store state of a session does not know. */
export interface SessionSummaryFacts {
  /** "owner/name" from repo detection; null when the repository was not detected. */
  repoFullName: string | null;
  ticketId?: string;
  /** epoch ms; used when the session state has no start time. */
  startedAt?: number;
  /** epoch ms */
  endedAt: number;
  /** Outcome set by whoever ended the session (markSessionOutcome); otherwise derived from the exit. */
  outcome?: SessionOutcome;
}

/**
 * How the session ended, from what the store recorded.
 *
 * The app store records an exit code only when the agent process exited by
 * itself. A session closed through closeSession() (the user closed the tab,
 * the web app or a job runner closed it) is killed without an exit event, so
 * it has neither a code nor a signal: `stopped`.
 */
export function deriveExit(session: Pick<SessionState, "exitCode" | "exitSignal">): {
  exitCode: number | null;
  outcome: SessionOutcome;
} {
  if (session.exitSignal) return { exitCode: null, outcome: "failed" };
  if (session.exitCode === undefined) return { exitCode: null, outcome: "stopped" };
  return { exitCode: session.exitCode, outcome: session.exitCode === 0 ? "completed" : "failed" };
}

function finiteOrUndefined(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Build the summary of an ended session. Pure: no stores, no clock. */
export function buildSessionSummary(session: EndedSession, facts: SessionSummaryFacts): SessionSummary {
  const exit = deriveExit(session);
  const endedAt = facts.endedAt;
  const startedAt = Math.min(session.startedAt ?? facts.startedAt ?? endedAt, endedAt);
  const costUsd = finiteOrUndefined(session.totalCostUsd);
  const linesAdded = finiteOrUndefined(session.totalLinesAdded);
  const linesRemoved = finiteOrUndefined(session.totalLinesRemoved);

  return {
    sessionId: session.id,
    driver: session.driverName,
    model: session.modelId ?? null,
    repoFullName: facts.repoFullName,
    // Last segment only: the full path can name the user and their directories.
    cwdBasename: path.basename(session.cwd),
    startedAt,
    endedAt,
    durationMs: endedAt - startedAt,
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(linesAdded !== undefined ? { linesAdded } : {}),
    ...(linesRemoved !== undefined ? { linesRemoved } : {}),
    ...(facts.ticketId ? { ticketId: facts.ticketId } : {}),
    exitCode: exit.exitCode,
    outcome: facts.outcome ?? exit.outcome,
    startedBy: session.startedBy ?? "user",
  };
}

// ---- Outcomes set by whoever ends a session --------------------------------

const markedOutcomes = new Map<string, SessionOutcome>();

/**
 * Say how a session is about to end, before closing it: a handoff marks the
 * source session `handed_off`, the orchestrator's stop_session `stopped`.
 * Without a mark the outcome comes from the exit (see deriveExit).
 */
export function markSessionOutcome(sessionId: string, outcome: SessionOutcome): void {
  markedOutcomes.set(sessionId, outcome);
}

// ---- Reporter ----------------------------------------------------------------

type Subscribe<S> = (listener: (state: S, prevState: S) => void) => () => void;

export interface SessionSummaryReporterDeps {
  send: (msg: CliSessionSummaryMsg) => void;
  /** Defaults: the app store, the relay store, the settings and the ticket tracker of this process. */
  sessions?: { getState: () => Pick<AppState, "sessions">; subscribe: Subscribe<Pick<AppState, "sessions">> };
  relay?: {
    getState: () => Pick<RelayState, "connectionStatus" | "sessionOrgSettings">;
    subscribe: Subscribe<Pick<RelayState, "connectionStatus" | "sessionOrgSettings">>;
  };
  isEnabled?: () => boolean;
  getTicketForSession?: (sessionId: string) => string | undefined;
  now?: () => number;
}

export type SummarySkipReason = "disabled" | "relay_disconnected" | "no_org_repo";

export class SessionSummaryReporter {
  private send: SessionSummaryReporterDeps["send"];
  private readonly sessions: NonNullable<SessionSummaryReporterDeps["sessions"]>;
  private readonly relay: NonNullable<SessionSummaryReporterDeps["relay"]>;
  private readonly isEnabled: () => boolean;
  private readonly getTicketForSession: (sessionId: string) => string | undefined;
  private readonly now: () => number;

  /** sessionId -> "owner/name", for sessions whose repository belongs to an organisation. */
  private readonly repos = new Map<string, string>();
  private readonly tickets = new Map<string, string>();
  private readonly firstSeen = new Map<string, number>();
  private unsubs: Array<() => void> = [];

  constructor(deps: SessionSummaryReporterDeps) {
    this.send = deps.send;
    this.sessions = deps.sessions ?? appStore;
    this.relay = deps.relay ?? relayStore;
    this.isEnabled = deps.isEnabled ?? (() => settingsStore.getState().config.relay.sendSessionSummaries !== false);
    this.getTicketForSession = deps.getTicketForSession ?? ((id) => ticketTracker.getTicketForSession(id));
    this.now = deps.now ?? Date.now;
  }

  setSend(send: SessionSummaryReporterDeps["send"]): void {
    this.send = send;
  }

  /** Start watching sessions. Returns a function that stops it. */
  start(): () => void {
    if (this.unsubs.length > 0) return () => this.stop();

    this.noteRepos(this.relay.getState().sessionOrgSettings);
    this.noteLiveSessions(this.sessions.getState().sessions);

    this.unsubs.push(
      this.relay.subscribe((state, prev) => {
        if (state.sessionOrgSettings !== prev.sessionOrgSettings) this.noteRepos(state.sessionOrgSettings);
      }),
      this.sessions.subscribe((state, prev) => {
        if (state.sessions === prev.sessions) return;
        this.noteLiveSessions(state.sessions);
        const live = new Set(state.sessions.map((s) => s.id));
        for (const ended of prev.sessions) {
          if (!live.has(ended.id)) this.sessionEnded(ended);
        }
      }),
    );
    return () => this.stop();
  }

  stop(): void {
    for (const unsub of this.unsubs) unsub();
    this.unsubs = [];
  }

  /** Why a session's summary would not be sent right now; null when it would be. */
  skipReason(sessionId: string): SummarySkipReason | null {
    if (!this.isEnabled()) return "disabled";
    if (this.relay.getState().connectionStatus !== "connected") return "relay_disconnected";
    if (!this.repos.has(sessionId)) return "no_org_repo";
    return null;
  }

  private noteRepos(detected: RelayState["sessionOrgSettings"]): void {
    // Entries are only added here: connector-store clears the relay store's
    // copy when the session goes away, before sessionEnded() runs.
    for (const [sessionId, org] of detected) this.repos.set(sessionId, org.repoFullName);
  }

  private noteLiveSessions(sessions: readonly SessionState[]): void {
    for (const s of sessions) {
      if (!this.firstSeen.has(s.id)) this.firstSeen.set(s.id, this.now());
      // A job runner clears the ticket mapping before it closes the session.
      if (!this.tickets.has(s.id)) {
        const ticketId = this.getTicketForSession(s.id);
        if (ticketId) this.tickets.set(s.id, ticketId);
      }
    }
  }

  private sessionEnded(session: SessionState): void {
    const id = session.id;
    const skip = this.skipReason(id);
    const repoFullName = this.repos.get(id) ?? null;
    const ticketId = this.tickets.get(id) ?? this.getTicketForSession(id);
    const startedAt = this.firstSeen.get(id);
    const outcome = markedOutcomes.get(id);

    this.repos.delete(id);
    this.tickets.delete(id);
    this.firstSeen.delete(id);
    markedOutcomes.delete(id);

    if (skip) {
      debugLog(`relay: no session summary for ${id} (${skip})`);
      return;
    }
    try {
      const summary = buildSessionSummary(session, { repoFullName, ticketId, startedAt, endedAt: this.now(), outcome });
      this.send({ type: "cli_session_summary", summary });
    } catch (err) {
      debugLog(`relay: session summary for ${id} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

let reporter: SessionSummaryReporter | null = null;

/**
 * Report every session that ends from now on (once per process; a later call
 * only replaces the sender). Call it before subscribing anything that sends
 * cli_unregister_session, so the summary leaves first.
 */
export function startSessionSummaries(send: SessionSummaryReporterDeps["send"]): void {
  if (reporter) {
    reporter.setSend(send);
    return;
  }
  reporter = new SessionSummaryReporter({ send });
  reporter.start();
}

/** Test helper. */
export function _resetSessionSummaries(): void {
  reporter?.stop();
  reporter = null;
  markedOutcomes.clear();
}
