import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TicketPhaseBus } from "../contracts/ticket-phase-bus.js";
import type { SessionState } from "../store/app-store.js";
import type { OrchestratorEvent } from "./events.js";
import { SessionMonitor, watchTicketPhases, type SessionsView } from "./sources.js";

class FakeSessions implements SessionsView {
  sessions: SessionState[] = [];
  private listeners = new Set<() => void>();
  outputs = new Map<string, () => void>();
  getSessions(): SessionState[] {
    return this.sessions;
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  onOutput(sessionId: string, listener: () => void): (() => void) | null {
    this.outputs.set(sessionId, listener);
    return () => this.outputs.delete(sessionId);
  }
  set(next: SessionState[]): void {
    this.sessions = next;
    for (const l of this.listeners) l();
  }
  add(id: string, patch: Partial<SessionState> = {}): void {
    this.set([...this.sessions, { id, driverName: "claude", displayName: "Claude Code", cwd: `/work/${id}-repo`, status: "idle", ...patch }]);
  }
  patch(id: string, patch: Partial<SessionState>): void {
    this.set(this.sessions.map((s) => (s.id === id ? { ...s, ...patch } : s)));
  }
  remove(id: string): void {
    this.set(this.sessions.filter((s) => s.id !== id));
  }
}

let view: FakeSessions;
let events: OrchestratorEvent[];
let monitor: SessionMonitor;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 5, 1, 10, 0, 0));
  view = new FakeSessions();
  events = [];
  monitor = new SessionMonitor({
    push: (e) => events.push(e),
    sessions: view,
    getTicketId: (id) => (id === "session-3" ? "T-3" : undefined),
    stuckAfterMs: 10 * 60_000,
    stuckCheckMs: 30_000,
  });
});

afterEach(() => {
  monitor.stop();
  vi.useRealTimers();
});

describe("SessionMonitor", () => {
  it("does not report the state of sessions that already exist when it starts", () => {
    view.add("session-2", { status: "waiting_input" });
    monitor.start();
    expect(events).toEqual([]);
    expect(monitor.lastActivityAt("session-2")).toBe(Date.now());
    expect(monitor.lastActivityAt("session-404")).toBeNull();
  });

  it("reports a session that starts waiting for input, with what Flaio knows about it", () => {
    monitor.start();
    view.add("session-3");
    view.patch("session-3", { status: "running" });
    expect(events).toEqual([]);
    view.patch("session-3", { status: "waiting_input", detailedStatus: { state: "waiting_input", detail: "prompt" } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "session_waiting_input",
      key: "session_waiting_input:session-3",
      sessionId: "session-3",
      fields: { driver: "claude", dir: "session-3-repo", ticket: "T-3", detail: "prompt" },
    });
    // unrelated store updates and repeated identical statuses add nothing
    view.patch("session-3", { totalCostUsd: 1 });
    view.patch("session-3", { status: "waiting_input" });
    expect(events).toHaveLength(1);
  });

  it("marks a waiting event stale once the session has moved on", () => {
    monitor.start();
    view.add("session-2", { status: "running" });
    view.patch("session-2", { status: "waiting_input" });
    expect(events[0]?.isStale?.()).toBe(false);
    view.patch("session-2", { status: "running" });
    expect(events[0]?.isStale?.()).toBe(true);
    view.patch("session-2", { status: "waiting_input" });
    expect(events).toHaveLength(2);
    expect(events[1]?.isStale?.()).toBe(false);
    view.remove("session-2");
    expect(events[1]?.isStale?.()).toBe(true);
  });

  it("reports a session that starts waiting for a permission", () => {
    monitor.start();
    view.add("session-2", { status: "running" });
    view.patch("session-2", { status: "waiting_permission", currentTool: "Bash" });
    expect(events[0]).toMatchObject({ kind: "session_waiting_permission", sessionId: "session-2", fields: { tool: "Bash" } });
  });

  it("reports an exit with its exit code, once", () => {
    monitor.start();
    view.add("session-2", { status: "running" });
    // the store's order on a real exit: status, then exit code, then removal
    view.patch("session-2", { status: "exited" });
    expect(events).toEqual([]);
    view.patch("session-2", { exitCode: 2 });
    view.remove("session-2");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "session_exited", sessionId: "session-2", fields: { exitCode: 2, dir: "session-2-repo" } });
    expect(monitor.lastActivityAt("session-2")).toBeNull();
  });

  it("reports a session that was closed without an exit code", () => {
    monitor.start();
    view.add("session-2", { status: "running" });
    view.remove("session-2");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "session_exited", fields: { exitCode: "none" } });
  });

  it("does not report the exit of a session the orchestrator stopped itself", () => {
    monitor.start();
    view.add("session-2", { status: "running" });
    monitor.expectExit("session-2");
    view.remove("session-2");
    expect(events).toEqual([]);
  });

  it("reports a working session that produced no output for too long, once per quiet spell", () => {
    monitor.start();
    view.add("session-2", { status: "running" });
    view.add("session-3", { status: "waiting_input" });
    const output = view.outputs.get("session-2") as () => void;

    vi.advanceTimersByTime(9 * 60_000);
    output(); // still printing
    vi.advanceTimersByTime(9 * 60_000);
    expect(events).toEqual([]);

    vi.advanceTimersByTime(2 * 60_000);
    expect(events).toHaveLength(1); // session-3 is waiting, so it is never "stuck"
    expect(events[0]).toMatchObject({ kind: "session_stuck", sessionId: "session-2", fields: { quietMinutes: 10 } });
    expect(events[0]?.isStale?.()).toBe(false);

    vi.advanceTimersByTime(30 * 60_000);
    expect(events).toHaveLength(1);

    output(); // it came back to life: the old report is stale, a new quiet spell reports again
    expect(events[0]?.isStale?.()).toBe(true);
    vi.advanceTimersByTime(11 * 60_000);
    expect(events).toHaveLength(2);
  });

  it("tracks the last activity from output and status changes", () => {
    monitor.start();
    view.add("session-2", { status: "running" });
    const t0 = Date.now();
    vi.advanceTimersByTime(5000);
    (view.outputs.get("session-2") as () => void)();
    expect(monitor.lastActivityAt("session-2")).toBe(t0 + 5000);
    vi.advanceTimersByTime(5000);
    view.patch("session-2", { status: "waiting_input" });
    expect(monitor.lastActivityAt("session-2")).toBe(t0 + 10_000);
  });

  it("stops listening", () => {
    monitor.start();
    view.add("session-2", { status: "running" });
    monitor.stop();
    expect(view.outputs.size).toBe(0);
    view.patch("session-2", { status: "waiting_input" });
    vi.advanceTimersByTime(60 * 60_000);
    expect(events).toEqual([]);
  });
});

describe("watchTicketPhases", () => {
  it("turns phase_complete into an event whose summary is untrusted text", () => {
    const bus = new TicketPhaseBus();
    const off = watchTicketPhases((e) => events.push(e), {
      bus,
      getSessionForTicket: (t) => (t === "T-1" ? "session-7" : undefined),
    });
    bus.emitEvent("phase_complete", { ticketId: "T-1", jobId: "j1", completion: { result: "success", summary: "All done", testsRun: [] } });
    bus.emitEvent("progress", { ticketId: "T-1", jobId: "j1", progress: { step: "x", status: "done" } });
    expect(events).toEqual([
      {
        kind: "phase_complete",
        key: "phase_complete:T-1:j1",
        at: Date.now(),
        sessionId: "session-7",
        fields: { ticket: "T-1", job: "j1", result: "success" },
        untrusted: { summary: "All done" },
      },
    ]);
    off();
    bus.emitEvent("phase_complete", { ticketId: "T-2", jobId: null, completion: { result: "failed", summary: "x", testsRun: [] } });
    expect(events).toHaveLength(1);
  });
});
