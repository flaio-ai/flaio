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
//
// Identity: `summary.sessionId` is the session's `reportId`, a UUID created
// with the session. The local id (`session-N`) starts again at 1 on every
// Flaio run, so it cannot name a session across runs: summaries of different
// runs would share an id (and overwrote each other on platforms that stored
// them under the session id alone).
// Everything inside this process (this module's own maps, markSessionOutcome,
// the relay's session registration) keeps using the local id.
//
// Sessions still open when Flaio quits are summarised by
// flushSessionSummaries() (called from RelayClient.stop on a clean shutdown).
//
// Round 3 (K3), summary text: when relay_repo_detected said the org turned
// session summaries on, a session that is worth it (isSummaryWorthy: not
// handed off, at least five minutes or a commit) gets a five-line text
// written by its own agent from its local transcript (src/summaries), with a
// timeout and a git-facts fallback. The message then leaves once the text is
// ready instead of right away. Sessions flushed at shutdown get no text (no
// time to ask). The transcript itself never leaves the machine.
// ---------------------------------------------------------------------------

import path from "node:path";
import type { SessionOutcome, SessionSummary } from "../contracts/supervisor.js";
import type { AgentSessionInfo } from "../agents/agent-session.js";
import { appStore, getSessionInstance, type AppState, type SessionState } from "../store/app-store.js";
import { settingsStore } from "../store/settings-store.js";
import { makeDebugLog } from "../connectors/debug.js";
import type { CliSessionSummaryMsg } from "./relay-protocol.js";
import { relayStore, type RelayState } from "./relay-store.js";
import { ticketTracker } from "./ticket-tracker.js";
import {
  countCommitsSince,
  summarizeFromTranscript,
  type SummaryTextResult,
  type TranscriptSummaryInput,
} from "../summaries/index.js";
import { addSummaryText } from "./session-summary-text.js";
import { mapWith, mapWithout } from "./readonly-map.js";

const debugLog = makeDebugLog("relay");

/** The fields of an ended session a summary is built from (a SessionState of the app store). */
export type EndedSession = Pick<
  SessionState,
  | "id"
  | "reportId"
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
    // Globally unique (see the header). A state without one only exists in
    // tests: the app store gives every session a reportId.
    sessionId: session.reportId ?? session.id,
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
 * Say how a session (local id) ends, before it is closed: a handoff marks the
 * source session `handed_off`, a job runner marks the session of a finished
 * phase `completed` (Flaio closes that agent later, which would otherwise
 * read as `stopped`). The latest mark wins; `null` removes it. Without a mark
 * the outcome comes from the exit (see deriveExit).
 */
export function markSessionOutcome(sessionId: string, outcome: SessionOutcome | null): void {
  if (outcome === null) markedOutcomes.delete(sessionId);
  else markedOutcomes.set(sessionId, outcome);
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
  /** Agent CLI session id and transcript of a live session (default: the AgentSession instance). */
  getAgentInfo?: (sessionId: string) => AgentSessionInfo | undefined;
  /** K3: the agent's summary text (default: summarizeFromTranscript). */
  summarize?: (input: TranscriptSummaryInput) => Promise<SummaryTextResult>;
  /** K3: commits made in `cwd` since `sinceMs` (default: git log). */
  countCommits?: (cwd: string, sinceMs: number) => Promise<number>;
}

export type SummarySkipReason = "disabled" | "relay_disconnected" | "no_org_repo";

export class SessionSummaryReporter {
  private send: SessionSummaryReporterDeps["send"];
  private readonly sessions: NonNullable<SessionSummaryReporterDeps["sessions"]>;
  private readonly relay: NonNullable<SessionSummaryReporterDeps["relay"]>;
  private readonly isEnabled: () => boolean;
  private readonly getTicketForSession: (sessionId: string) => string | undefined;
  private readonly now: () => number;
  private readonly getAgentInfo: (sessionId: string) => AgentSessionInfo | undefined;
  private readonly summarize: (input: TranscriptSummaryInput) => Promise<SummaryTextResult>;
  private readonly countCommits: (cwd: string, sinceMs: number) => Promise<number>;

  // Per-session registries: each is replaced, never changed in place.
  /** sessionId -> "owner/name", for sessions whose repository belongs to an organisation. */
  private repos: ReadonlyMap<string, string> = new Map();
  /** Sessions whose org turned session summaries on (K3 text). */
  private textEnabled: ReadonlySet<string> = new Set();
  private agentInfo: ReadonlyMap<string, AgentSessionInfo> = new Map();
  /** Summaries waiting for their text (tests await them through whenIdle). */
  private pending: ReadonlySet<Promise<void>> = new Set();
  private tickets: ReadonlyMap<string, string> = new Map();
  private firstSeen: ReadonlyMap<string, number> = new Map();
  /** Sessions summarised while still open (flushOpenSessions): not reported again when they close. */
  private readonly flushed = new Set<string>();
  private unsubs: Array<() => void> = [];

  constructor(deps: SessionSummaryReporterDeps) {
    this.send = deps.send;
    this.sessions = deps.sessions ?? appStore;
    this.relay = deps.relay ?? relayStore;
    this.isEnabled = deps.isEnabled ?? (() => settingsStore.getState().config.relay.sendSessionSummaries !== false);
    this.getTicketForSession = deps.getTicketForSession ?? ((id) => ticketTracker.getTicketForSession(id));
    this.now = deps.now ?? Date.now;
    this.getAgentInfo = deps.getAgentInfo ?? ((id) => getSessionInstance(id)?.agentInfo);
    this.summarize = deps.summarize ?? ((input) => summarizeFromTranscript(input));
    this.countCommits = deps.countCommits ?? countCommitsSince;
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
          if (live.has(ended.id)) continue;
          if (this.flushed.delete(ended.id)) continue;
          this.sessionEnded(ended);
        }
      }),
    );
    return () => this.stop();
  }

  stop(): void {
    for (const unsub of this.unsubs) unsub();
    this.unsubs = [];
  }

  /**
   * Clean shutdown: summarise every session that is still open, as if it ended
   * now. An open session has no exit code, so without a mark its outcome is
   * `stopped`. Each session is reported once: closing it afterwards sends
   * nothing. Returns how many summaries were handed to `send`.
   */
  flushOpenSessions(): number {
    let sent = 0;
    for (const session of this.sessions.getState().sessions) {
      if (this.flushed.has(session.id)) continue;
      this.flushed.add(session.id);
      if (this.sessionEnded(session, { allowText: false })) sent++;
    }
    return sent;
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
    const entries = [...detected];
    this.repos = new Map([...this.repos, ...entries.map(([sessionId, org]): [string, string] => [sessionId, org.repoFullName])]);
    const withText = entries.filter(([, org]) => org.sessionSummariesEnabled === true).map(([sessionId]) => sessionId);
    this.textEnabled = new Set([...this.textEnabled, ...withText]);
  }

  /** Resolves when every summary waiting for its text has been sent or dropped. */
  async whenIdle(): Promise<void> {
    if (this.pending.size === 0) return;
    await Promise.all([...this.pending]);
    return this.whenIdle();
  }

  private noteLiveSessions(sessions: readonly SessionState[]): void {
    sessions.forEach((s) => this.noteLiveSession(s.id));
  }

  private noteLiveSession(id: string): void {
    if (!this.firstSeen.has(id)) this.firstSeen = mapWith(this.firstSeen, id, this.now());
    // A job runner clears the ticket mapping before it closes the session.
    const ticketId = this.tickets.has(id) ? undefined : this.getTicketForSession(id);
    if (ticketId) this.tickets = mapWith(this.tickets, id, ticketId);
    // The AgentSession instance is gone once the session ended: keep its agent identity.
    const info = this.liveAgentInfo(id);
    if (info?.transcriptPath) this.agentInfo = mapWith(this.agentInfo, id, { ...info });
  }

  /** The agent identity of a live session; undefined without an instance (tests, or a session being torn down). */
  private liveAgentInfo(id: string): AgentSessionInfo | undefined {
    try {
      return this.getAgentInfo(id);
    } catch {
      return undefined;
    }
  }

  /** Drop everything kept about a session (it ended, or was summarised). */
  private forget(id: string): void {
    this.repos = mapWithout(this.repos, id);
    this.tickets = mapWithout(this.tickets, id);
    this.firstSeen = mapWithout(this.firstSeen, id);
    markedOutcomes.delete(id);
    this.textEnabled = new Set([...this.textEnabled].filter((sessionId) => sessionId !== id));
    this.agentInfo = mapWithout(this.agentInfo, id);
  }

  /** Send the summary of an ended session. True when it was handed to `send`. */
  private sessionEnded(session: SessionState, opts: { allowText: boolean } = { allowText: true }): boolean {
    const id = session.id;
    const wantsText = opts.allowText && this.textEnabled.has(id);
    const agentInfo = this.agentInfo.get(id);
    const skip = this.skipReason(id);
    const repoFullName = this.repos.get(id) ?? null;
    const ticketId = this.tickets.get(id) ?? this.getTicketForSession(id);
    const startedAt = this.firstSeen.get(id);
    const outcome = markedOutcomes.get(id);
    this.forget(id);

    if (skip) {
      debugLog(`relay: no session summary for ${id} (${skip})`);
      return false;
    }
    try {
      const summary = buildSessionSummary(session, { repoFullName, ticketId, startedAt, endedAt: this.now(), outcome });
      if (!wantsText || summary.outcome === "handed_off") {
        this.send({ type: "cli_session_summary", summary });
        return true;
      }
      this.track(this.sendWithText(session, summary, agentInfo));
      return true;
    } catch (err) {
      debugLog(`relay: session summary for ${id} failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /** Keep a summary waiting for its text in `pending` until it settles. */
  private track(task: Promise<void>): void {
    const settled = task.finally(() => {
      this.pending = new Set([...this.pending].filter((p) => p !== settled));
    });
    this.pending = new Set([...this.pending, settled]);
  }

  /**
   * K3: ask for the summary text when the session is worth it, then send.
   * Never rejects: any failure sends the summary without text.
   */
  private async sendWithText(session: SessionState, summary: SessionSummary, agentInfo: AgentSessionInfo | undefined): Promise<void> {
    const withText = await addSummaryText(session, summary, agentInfo, {
      summarize: this.summarize,
      countCommits: this.countCommits,
      log: debugLog,
    }).catch((err: unknown) => {
      debugLog(`relay: summary text for ${session.id} failed: ${err instanceof Error ? err.message : String(err)}`);
      return summary;
    });
    // Nothing is queued: the relay may have gone away while the agent wrote.
    if (this.relay.getState().connectionStatus !== "connected") {
      debugLog(`relay: no session summary for ${session.id} (relay_disconnected after summarising)`);
      return;
    }
    try {
      this.send({ type: "cli_session_summary", summary: withText });
    } catch (err) {
      debugLog(`relay: session summary for ${session.id} failed: ${err instanceof Error ? err.message : String(err)}`);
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

/**
 * Clean shutdown of the CLI: send the summary of every session still open.
 * Returns how many were sent (0 when summaries never started). The caller
 * gives the socket a moment to drain before closing it.
 */
export function flushSessionSummaries(): number {
  return reporter?.flushOpenSessions() ?? 0;
}

/** Test helper. */
export function _resetSessionSummaries(): void {
  reporter?.stop();
  reporter = null;
  markedOutcomes.clear();
}
