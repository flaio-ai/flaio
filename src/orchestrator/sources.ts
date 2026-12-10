// ---------------------------------------------------------------------------
// Local event sources of the orchestrator inbox.
//
//   SessionMonitor     — watches the app store: a session started waiting for
//                        input or for a permission, exited, or went quiet
//                        while it should be working. Also keeps the "last
//                        activity" time list_sessions reports.
//   watchTicketPhases  — a ticket agent called complete_phase (ticketPhaseBus).
//
// A source only builds OrchestratorEvents and hands them to `push`. Later
// slices add sources (schedule ticks, platform events) next to these; the
// inbox and its delivery do not change.
// ---------------------------------------------------------------------------

import path from "node:path";
import type { AgentStatus } from "../agents/drivers/base-driver.js";
import { ticketPhaseBus, type TicketPhaseBus, type TicketPhaseBusEvents } from "../contracts/ticket-phase-bus.js";
import { appStore, getSessionInstance, type SessionState } from "../store/app-store.js";
import type { OrchestratorEvent } from "./events.js";

/** The part of the app store the monitor reads. */
export interface SessionsView {
  getSessions(): SessionState[];
  subscribe(listener: () => void): () => void;
  /** Subscribe to a session's raw terminal output; null when the session has no live instance. */
  onOutput(sessionId: string, listener: () => void): (() => void) | null;
}

export const appSessionsView: SessionsView = {
  getSessions: () => appStore.getState().sessions,
  subscribe: (listener) => appStore.subscribe(listener),
  onOutput: (sessionId, listener) => getSessionInstance(sessionId)?.onRawData(listener) ?? null,
};

/** A session that should be working is reported stuck after this long without output. */
export const DEFAULT_STUCK_AFTER_MS = 10 * 60 * 1000;
const DEFAULT_STUCK_CHECK_MS = 30 * 1000;

export interface SessionMonitorOptions {
  push: (event: OrchestratorEvent) => void;
  sessions?: SessionsView;
  /** Ticket a session works on, if any. */
  getTicketId?: (sessionId: string) => string | undefined;
  stuckAfterMs?: number;
  stuckCheckMs?: number;
  now?: () => number;
}

interface Tracked {
  state: SessionState;
  status: AgentStatus;
  lastActivityAt: number;
  stuckReported: boolean;
  exitReported: boolean;
  offOutput: (() => void) | null;
}

const WAITING_KINDS: Partial<Record<AgentStatus, string>> = {
  waiting_input: "session_waiting_input",
  waiting_permission: "session_waiting_permission",
};

export class SessionMonitor {
  private readonly push: (event: OrchestratorEvent) => void;
  private readonly sessions: SessionsView;
  private readonly getTicketId: (sessionId: string) => string | undefined;
  private readonly stuckAfterMs: number;
  private readonly stuckCheckMs: number;
  private readonly now: () => number;

  private tracked = new Map<string, Tracked>();
  /** Sessions the orchestrator stopped itself: their exit is not news to it. */
  private expectedExits = new Set<string>();
  private unsubscribe: (() => void) | null = null;
  private stuckTimer: ReturnType<typeof setInterval> | null = null;
  private lastSessionsRef: SessionState[] | null = null;

  constructor(options: SessionMonitorOptions) {
    this.push = options.push;
    this.sessions = options.sessions ?? appSessionsView;
    this.getTicketId = options.getTicketId ?? (() => undefined);
    this.stuckAfterMs = options.stuckAfterMs ?? DEFAULT_STUCK_AFTER_MS;
    this.stuckCheckMs = options.stuckCheckMs ?? DEFAULT_STUCK_CHECK_MS;
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.unsubscribe) return;
    // Sessions that already exist are tracked without reporting their current state.
    this.sync(true);
    this.unsubscribe = this.sessions.subscribe(() => this.sync(false));
    this.stuckTimer = setInterval(() => this.checkStuck(), this.stuckCheckMs);
    this.stuckTimer.unref?.();
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.stuckTimer) clearInterval(this.stuckTimer);
    this.stuckTimer = null;
    for (const t of this.tracked.values()) t.offOutput?.();
    this.tracked.clear();
    this.expectedExits.clear();
    this.lastSessionsRef = null;
  }

  /** epoch ms of the session's last terminal output or status change; null for an unknown session. */
  lastActivityAt(sessionId: string): number | null {
    return this.tracked.get(sessionId)?.lastActivityAt ?? null;
  }

  /** The orchestrator is about to stop this session: do not report its exit back to it. */
  expectExit(sessionId: string): void {
    this.expectedExits.add(sessionId);
  }

  private sync(initial: boolean): void {
    const sessions = this.sessions.getSessions();
    if (!initial && sessions === this.lastSessionsRef) return;
    this.lastSessionsRef = sessions;
    const now = this.now();
    const seen = new Set<string>();

    for (const s of sessions) {
      seen.add(s.id);
      const t = this.tracked.get(s.id);
      if (!t) {
        const entry: Tracked = {
          state: s,
          status: s.status,
          lastActivityAt: now,
          stuckReported: false,
          exitReported: false,
          offOutput: null,
        };
        entry.offOutput = this.sessions.onOutput(s.id, () => {
          entry.lastActivityAt = this.now();
          entry.stuckReported = false;
        });
        this.tracked.set(s.id, entry);
        continue;
      }
      t.state = s;
      // The store marks a session exited first and records its exit code right
      // after; the exit is reported once the code is known, or when the session
      // is removed (below), whichever comes first.
      if (s.status === "exited" && s.exitCode !== undefined) this.reportExit(t, now);
      if (s.status === t.status) continue;
      t.status = s.status;
      t.lastActivityAt = now;
      t.stuckReported = false;

      const kind = WAITING_KINDS[s.status];
      if (kind) {
        const status = s.status;
        this.push({
          kind,
          key: `${kind}:${s.id}`,
          at: now,
          sessionId: s.id,
          fields: { ...this.describe(s), detail: detailOf(s), tool: s.currentTool },
          // Still true only while the session sits in that very state.
          isStale: () => this.tracked.get(s.id)?.status !== status,
        });
      }
    }

    for (const [id, t] of this.tracked) {
      if (seen.has(id)) continue;
      this.reportExit(t, now);
      t.offOutput?.();
      this.tracked.delete(id);
      this.expectedExits.delete(id);
    }
  }

  private reportExit(t: Tracked, now: number): void {
    if (t.exitReported) return;
    t.exitReported = true;
    if (this.expectedExits.has(t.state.id)) return;
    this.push({
      kind: "session_exited",
      key: `session_exited:${t.state.id}`,
      at: now,
      sessionId: t.state.id,
      // No exit code = the session was closed (by the user or Flaio) rather than exiting by itself.
      fields: { ...this.describe(t.state), exitCode: t.state.exitCode ?? "none" },
    });
  }

  private checkStuck(): void {
    const now = this.now();
    for (const [id, t] of this.tracked) {
      if (t.stuckReported) continue;
      if (t.status !== "running" && t.status !== "starting") continue;
      const quietMs = now - t.lastActivityAt;
      if (quietMs < this.stuckAfterMs) continue;
      t.stuckReported = true;
      this.push({
        kind: "session_stuck",
        key: `session_stuck:${id}`,
        at: now,
        sessionId: id,
        fields: { ...this.describe(t.state), quietMinutes: Math.round(quietMs / 60_000), tool: t.state.currentTool },
        isStale: () => {
          const cur = this.tracked.get(id);
          return !cur || !cur.stuckReported || (cur.status !== "running" && cur.status !== "starting");
        },
      });
    }
  }

  private describe(s: SessionState): Record<string, string | undefined> {
    return { driver: s.driverName, dir: path.basename(s.cwd), ticket: this.getTicketId(s.id) };
  }
}

function detailOf(s: SessionState): string | undefined {
  const d = s.detailedStatus;
  return d && "detail" in d ? d.detail : undefined;
}

/** Feed `phase_complete` events of ticket agents into the inbox. Returns a function that stops it. */
export function watchTicketPhases(
  push: (event: OrchestratorEvent) => void,
  options: { bus?: TicketPhaseBus; getSessionForTicket?: (ticketId: string) => string | undefined; now?: () => number } = {},
): () => void {
  const bus = options.bus ?? ticketPhaseBus;
  const now = options.now ?? Date.now;
  const listener = (p: TicketPhaseBusEvents["phase_complete"]) => {
    push({
      kind: "phase_complete",
      key: `phase_complete:${p.ticketId}:${p.jobId ?? "-"}`,
      at: now(),
      sessionId: options.getSessionForTicket?.(p.ticketId) ?? null,
      fields: { ticket: p.ticketId, job: p.jobId, result: p.completion.result },
      // The summary is written by the ticket agent.
      untrusted: { summary: p.completion.summary },
    });
  };
  bus.onEvent("phase_complete", listener);
  return () => {
    bus.offEvent("phase_complete", listener);
  };
}
