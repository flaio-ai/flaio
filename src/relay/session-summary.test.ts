import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStore } from "zustand/vanilla";
import { DEFAULTS } from "../config/defaults.js";
import { sessionMetadataStore } from "../agents/session-metadata.js";
import { appStore, getSessionInstance, type SessionState } from "../store/app-store.js";
import type { CliSessionSummaryMsg } from "./relay-protocol.js";
import { clearSessionState, relayStore, setSessionOrgSettings, type OrgRepoSettings, type RelayState } from "./relay-store.js";
import {
  _resetSessionSummaries,
  buildSessionSummary,
  deriveExit,
  markSessionOutcome,
  SessionSummaryReporter,
  type EndedSession,
} from "./session-summary.js";
import type { SummaryTextResult, TranscriptSummaryInput } from "../summaries/index.js";

const CWD = "/Users/someone/secret-projects/acme-api";

function ended(patch: Partial<EndedSession> = {}): EndedSession {
  return { id: "session-7", driverName: "claude", cwd: CWD, startedAt: 1_000, ...patch };
}

function org(repoFullName = "acme/api"): OrgRepoSettings {
  return { orgId: "org1", orgName: "Acme", repoId: "r1", repoName: "api", repoFullName, settings: {}, enforced: {} };
}

describe("buildSessionSummary", () => {
  it("builds the summary the contract defines, and nothing else", () => {
    const summary = buildSessionSummary(
      ended({
        modelId: "claude-opus-4-6",
        totalCostUsd: 1.25,
        totalLinesAdded: 40,
        totalLinesRemoved: 3,
        exitCode: 0,
        startedBy: "job",
      }),
      { repoFullName: "acme/api", ticketId: "t1", endedAt: 61_000 },
    );
    expect(summary).toEqual({
      sessionId: "session-7",
      driver: "claude",
      model: "claude-opus-4-6",
      repoFullName: "acme/api",
      cwdBasename: "acme-api",
      startedAt: 1_000,
      endedAt: 61_000,
      durationMs: 60_000,
      costUsd: 1.25,
      linesAdded: 40,
      linesRemoved: 3,
      ticketId: "t1",
      exitCode: 0,
      outcome: "completed",
      startedBy: "job",
    });
  });

  it("reports the globally unique id of the session, not the per-process one", () => {
    const reportId = "0b0f6f0e-6f67-4c3e-9d57-3f1f3f1b8a11";
    const summary = buildSessionSummary(ended({ reportId, exitCode: 0 }), { repoFullName: null, endedAt: 2_000 });
    expect(summary.sessionId).toBe(reportId);
    expect(JSON.stringify(summary)).not.toContain("session-7");
  });

  it("never carries the full working directory", () => {
    const summary = buildSessionSummary(ended({ exitCode: 0 }), { repoFullName: null, endedAt: 2_000 });
    expect(summary.cwdBasename).toBe("acme-api");
    expect(JSON.stringify(summary)).not.toContain("someone");
    expect(JSON.stringify(summary)).not.toContain("secret-projects");
  });

  it("leaves out what is not known and defaults startedBy to the user", () => {
    const summary = buildSessionSummary(ended({ exitCode: 0, totalCostUsd: Number.NaN }), { repoFullName: null, endedAt: 2_000 });
    expect(summary.model).toBeNull();
    expect(summary.repoFullName).toBeNull();
    expect(summary.startedBy).toBe("user");
    for (const key of ["costUsd", "linesAdded", "linesRemoved", "ticketId"]) expect(summary).not.toHaveProperty(key);
  });

  it("keeps a zero cost and zero line counts", () => {
    const summary = buildSessionSummary(ended({ exitCode: 0, totalCostUsd: 0, totalLinesAdded: 0, totalLinesRemoved: 0 }), {
      repoFullName: null,
      endedAt: 2_000,
    });
    expect(summary).toMatchObject({ costUsd: 0, linesAdded: 0, linesRemoved: 0 });
  });

  it("falls back to the time the session was first seen, and never reports a negative duration", () => {
    const seen = buildSessionSummary(ended({ startedAt: undefined }), { repoFullName: null, startedAt: 500, endedAt: 2_000 });
    expect(seen).toMatchObject({ startedAt: 500, durationMs: 1_500 });
    const clockWentBack = buildSessionSummary(ended({ startedAt: 5_000 }), { repoFullName: null, endedAt: 2_000 });
    expect(clockWentBack).toMatchObject({ startedAt: 2_000, endedAt: 2_000, durationMs: 0 });
  });

  it("derives the outcome from the exit", () => {
    expect(deriveExit({ exitCode: 0 })).toEqual({ exitCode: 0, outcome: "completed" });
    expect(deriveExit({ exitCode: 2 })).toEqual({ exitCode: 2, outcome: "failed" });
    // Killed by a signal: no exit code.
    expect(deriveExit({ exitCode: 0, exitSignal: 9 })).toEqual({ exitCode: null, outcome: "failed" });
    // Closed through closeSession(): no exit event at all.
    expect(deriveExit({})).toEqual({ exitCode: null, outcome: "stopped" });
  });

  it("prefers an outcome that was set by whoever ended the session", () => {
    const summary = buildSessionSummary(ended(), { repoFullName: null, endedAt: 2_000, outcome: "handed_off" });
    expect(summary).toMatchObject({ outcome: "handed_off", exitCode: null });
  });
});

describe("config", () => {
  it("sends session summaries by default", () => {
    expect(DEFAULTS.relay.sendSessionSummaries).toBe(true);
  });
});

// ---- Reporter with stand-in stores ------------------------------------------

type RelaySlice = Pick<RelayState, "connectionStatus" | "sessionOrgSettings">;

function harness(opts: { enabled?: boolean; status?: RelayState["connectionStatus"] } = {}) {
  const sessions = createStore<{ sessions: SessionState[] }>(() => ({ sessions: [] }));
  const relay = createStore<RelaySlice>(() => ({
    connectionStatus: opts.status ?? "connected",
    sessionOrgSettings: new Map(),
  }));
  const sent: CliSessionSummaryMsg[] = [];
  const tickets = new Map<string, string>();
  let enabled = opts.enabled ?? true;
  let clock = 10_000;
  const reporter = new SessionSummaryReporter({
    send: (msg) => sent.push(msg),
    sessions,
    relay,
    isEnabled: () => enabled,
    getTicketForSession: (id) => tickets.get(id),
    now: () => clock,
  });
  reporter.start();

  return {
    reporter,
    sent,
    tickets,
    relay,
    setEnabled: (value: boolean) => (enabled = value),
    advance: (ms: number) => (clock += ms),
    add: (patch: Partial<SessionState> = {}) => {
      const s: SessionState = { id: "s1", driverName: "claude", displayName: "Claude Code", cwd: CWD, status: "running", ...patch };
      sessions.setState((prev) => ({ sessions: [...prev.sessions, s] }));
      return s.id;
    },
    patch: (id: string, patch: Partial<SessionState>) =>
      sessions.setState((prev) => ({ sessions: prev.sessions.map((s) => (s.id === id ? { ...s, ...patch } : s)) })),
    remove: (id: string) => sessions.setState((prev) => ({ sessions: prev.sessions.filter((s) => s.id !== id) })),
    detect: (id: string, repoFullName = "acme/api") =>
      relay.setState((prev) => ({ sessionOrgSettings: new Map(prev.sessionOrgSettings).set(id, org(repoFullName)) })),
    forget: (id: string) =>
      relay.setState((prev) => {
        const next = new Map(prev.sessionOrgSettings);
        next.delete(id);
        return { sessionOrgSettings: next };
      }),
  };
}

describe("SessionSummaryReporter", () => {
  afterEach(() => _resetSessionSummaries());

  it("sends one summary when a session in an organisation's repository ends", () => {
    const h = harness();
    const id = h.add({ startedAt: 9_000, startedBy: "user" });
    h.detect(id);
    h.patch(id, { modelId: "claude-sonnet-4-6", totalCostUsd: 0.5, totalLinesAdded: 12, totalLinesRemoved: 4 });
    h.advance(5_000);
    h.patch(id, { exitCode: 0 });
    h.remove(id);

    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toEqual({
      type: "cli_session_summary",
      summary: {
        sessionId: "s1",
        driver: "claude",
        model: "claude-sonnet-4-6",
        repoFullName: "acme/api",
        cwdBasename: "acme-api",
        startedAt: 9_000,
        endedAt: 15_000,
        durationMs: 6_000,
        costUsd: 0.5,
        linesAdded: 12,
        linesRemoved: 4,
        exitCode: 0,
        outcome: "completed",
        startedBy: "user",
      },
    });

    // Unrelated store changes afterwards do not send it again.
    h.add({ id: "s2" });
    expect(h.sent).toHaveLength(1);
  });

  it("does not send when the session's repository was not detected as an organisation's", () => {
    const h = harness();
    const id = h.add();
    h.remove(id);
    expect(h.sent).toEqual([]);
  });

  it("does not send for another session's detected repository", () => {
    const h = harness();
    const id = h.add();
    h.add({ id: "s2" });
    h.detect("s2");
    h.remove(id);
    expect(h.sent).toEqual([]);
  });

  it("does not send while the relay is not connected", () => {
    for (const status of ["disconnected", "connecting", "authenticating", "error"] as const) {
      const h = harness({ status });
      const id = h.add();
      h.detect(id);
      expect(h.reporter.skipReason(id)).toBe("relay_disconnected");
      h.remove(id);
      expect(h.sent).toEqual([]);
    }
  });

  it("does not send when relay.sendSessionSummaries is off, and reads the setting when the session ends", () => {
    const h = harness({ enabled: false });
    const a = h.add();
    h.detect(a);
    expect(h.reporter.skipReason(a)).toBe("disabled");
    h.remove(a);
    expect(h.sent).toEqual([]);

    h.setEnabled(true);
    const b = h.add({ id: "s2" });
    h.detect(b);
    h.remove(b);
    expect(h.sent).toHaveLength(1);
  });

  it("keeps the detected repository after the relay store forgot it", () => {
    const h = harness();
    const id = h.add();
    h.detect(id, "acme/web");
    h.forget(id);
    h.remove(id);
    expect(h.sent[0]?.summary.repoFullName).toBe("acme/web");
  });

  it("keeps the ticket after the job runner cleared the mapping", () => {
    const h = harness();
    const id = h.add({ startedBy: "job" });
    h.tickets.set(id, "ticket-9");
    h.patch(id, { status: "waiting_input" });
    h.detect(id);
    h.tickets.delete(id);
    h.remove(id);
    expect(h.sent[0]?.summary).toMatchObject({ ticketId: "ticket-9", startedBy: "job", outcome: "stopped", exitCode: null });
  });

  it("uses a marked outcome once", () => {
    const h = harness();
    const id = h.add();
    h.detect(id);
    markSessionOutcome(id, "handed_off");
    h.remove(id);
    expect(h.sent[0]?.summary.outcome).toBe("handed_off");

    // A later session that reuses nothing of it is not affected.
    const next = h.add({ id: "s2" });
    h.detect(next);
    h.remove(next);
    expect(h.sent[1]?.summary.outcome).toBe("stopped");
  });

  it("keeps the latest mark, and a null mark goes back to the exit", () => {
    const h = harness();
    const a = h.add({ id: "a" });
    h.detect(a);
    markSessionOutcome(a, "completed");
    markSessionOutcome(a, "handed_off");
    h.remove(a);
    expect(h.sent[0]?.summary.outcome).toBe("handed_off");

    const b = h.add({ id: "b" });
    h.detect(b);
    markSessionOutcome(b, "completed");
    markSessionOutcome(b, null);
    h.remove(b);
    expect(h.sent[1]?.summary.outcome).toBe("stopped");
  });

  it("reports a job session that Flaio closes after a finished phase as completed", () => {
    const h = harness();
    const id = h.add({ startedBy: "job" });
    h.detect(id);
    h.tickets.set(id, "ticket-1");
    markSessionOutcome(id, "completed");
    // Closed by the job runner (superseded by the next job): no exit code.
    h.remove(id);
    expect(h.sent[0]?.summary).toMatchObject({ outcome: "completed", exitCode: null, startedBy: "job", ticketId: "ticket-1" });
  });

  it("summarises the sessions still open on shutdown, once each", () => {
    const h = harness();
    const open = h.add({ id: "s1", reportId: "11111111-1111-4111-8111-111111111111", startedAt: 9_000 });
    const marked = h.add({ id: "s2", reportId: "22222222-2222-4222-8222-222222222222" });
    const personal = h.add({ id: "s3" });
    h.detect(open);
    h.detect(marked);
    markSessionOutcome(marked, "completed");
    h.advance(1_000);

    expect(h.reporter.flushOpenSessions()).toBe(2);
    expect(h.sent.map((m) => m.summary)).toEqual([
      expect.objectContaining({ sessionId: "11111111-1111-4111-8111-111111111111", outcome: "stopped", exitCode: null, endedAt: 11_000 }),
      expect.objectContaining({ sessionId: "22222222-2222-4222-8222-222222222222", outcome: "completed" }),
    ]);

    // A second flush, and the sessions closing afterwards, send nothing more.
    expect(h.reporter.flushOpenSessions()).toBe(0);
    h.remove(open);
    h.remove(marked);
    h.remove(personal);
    expect(h.sent).toHaveLength(2);

    // A session created after the flush is reported normally when it ends.
    const later = h.add({ id: "s4" });
    h.detect(later);
    h.remove(later);
    expect(h.sent).toHaveLength(3);
  });

  it("flushes nothing while the relay is not connected", () => {
    const h = harness({ status: "disconnected" });
    h.detect(h.add());
    expect(h.reporter.flushOpenSessions()).toBe(0);
    expect(h.sent).toHaveLength(0);
  });

  it("covers sessions that already existed when it started", () => {
    const sessions = createStore<{ sessions: SessionState[] }>(() => ({
      sessions: [{ id: "s1", driverName: "codex", displayName: "Codex", cwd: CWD, status: "running" }],
    }));
    const relay = createStore<RelaySlice>(() => ({
      connectionStatus: "connected",
      sessionOrgSettings: new Map([["s1", org()]]),
    }));
    const sent: CliSessionSummaryMsg[] = [];
    const reporter = new SessionSummaryReporter({
      send: (msg) => sent.push(msg),
      sessions,
      relay,
      isEnabled: () => true,
      getTicketForSession: () => undefined,
      now: () => 100,
    });
    const stop = reporter.start();
    sessions.setState({ sessions: [] });
    expect(sent[0]?.summary).toMatchObject({ sessionId: "s1", driver: "codex", startedAt: 100, repoFullName: "acme/api" });

    stop();
    sessions.setState({ sessions: [{ id: "s2", driverName: "codex", displayName: "Codex", cwd: CWD, status: "running" }] });
    sessions.setState({ sessions: [] });
    expect(sent).toHaveLength(1);
  });
});

// ---- The exit race, with the real stores and a real AgentSession --------------
//
// appStore.createSession() registers the first "exit" listener: it closes the
// session, which kills it (xterm disposed, metadata removed, listeners
// dropped), and connector-store then clears the detected repository. The
// summary must still carry what was known before.

describe("session exit race", () => {
  let sent: CliSessionSummaryMsg[];
  let reporter: SessionSummaryReporter;
  let unsubCleaner: () => void;

  beforeEach(() => {
    sent = [];
    relayStore.setState({ connectionStatus: "connected", sessionOrgSettings: new Map() });
    // Stand-in for connector-store: subscribed first, clears relay state of removed sessions.
    unsubCleaner = appStore.subscribe((state, prev) => {
      const live = new Set(state.sessions.map((s) => s.id));
      for (const s of prev.sessions) if (!live.has(s.id)) clearSessionState(s.id);
    });
    reporter = new SessionSummaryReporter({
      send: (msg) => sent.push(msg),
      isEnabled: () => true,
      getTicketForSession: () => undefined,
    });
    reporter.start();
  });

  afterEach(() => {
    reporter.stop();
    unsubCleaner();
    for (const s of appStore.getState().sessions) appStore.getState().closeSession(s.id);
    relayStore.setState({ connectionStatus: "disconnected", sessionOrgSettings: new Map() });
  });

  function startFakeSession(startedBy?: "job") {
    const session = appStore.getState().createSession("claude", CWD, 80, 24, undefined, startedBy);
    if (!session) throw new Error("no claude driver");
    setSessionOrgSettings(session.id, org());
    const metadata = { modelId: "claude-opus-4-6", totalCostUsd: 2.5, totalLinesAdded: 7, totalLinesRemoved: 1 };
    sessionMetadataStore.update(session.id, metadata);
    session.emit("metadata", metadata);
    return session;
  }

  it("summarises a session whose process exited, after everything about it is gone", () => {
    const session = startFakeSession();
    session.emit("exit", 0, 0);

    // The race: the session, its metadata and its detected repository are gone.
    expect(getSessionInstance(session.id)).toBeNull();
    expect(sessionMetadataStore.get(session.id)).toBeUndefined();
    expect(relayStore.getState().sessionOrgSettings.has(session.id)).toBe(false);

    expect(sent).toHaveLength(1);
    expect(session.reportId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(sent[0]?.summary).toMatchObject({
      // The summary names the session by its unique id; the local id restarts with every Flaio run.
      sessionId: session.reportId,
      driver: "claude",
      model: "claude-opus-4-6",
      repoFullName: "acme/api",
      cwdBasename: "acme-api",
      costUsd: 2.5,
      linesAdded: 7,
      linesRemoved: 1,
      exitCode: 0,
      outcome: "completed",
      startedBy: "user",
    });
    expect(sent[0]?.summary.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("reports a failing exit code and a signal", () => {
    const failed = startFakeSession();
    failed.emit("exit", 3, 0);
    expect(sent[0]?.summary).toMatchObject({ exitCode: 3, outcome: "failed" });

    const killed = startFakeSession();
    killed.emit("exit", 0, 15);
    expect(sent[1]?.summary).toMatchObject({ exitCode: null, outcome: "failed" });
  });

  it("reports a closed session as stopped, and a job session as started by a job", () => {
    const session = startFakeSession("job");
    appStore.getState().closeSession(session.id);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.summary).toMatchObject({ exitCode: null, outcome: "stopped", startedBy: "job", costUsd: 2.5 });
  });

  it("gives every session its own report id and keeps the short local id", () => {
    const a = startFakeSession();
    const b = startFakeSession();
    expect(a.id).toMatch(/^session-\d+-[0-9a-f]{6}$/);
    expect(a.reportId).not.toBe(b.reportId);
    expect(appStore.getState().sessions.find((s) => s.id === a.id)?.reportId).toBe(a.reportId);
    appStore.getState().closeSession(a.id);
    appStore.getState().closeSession(b.id);
    expect(sent.map((m) => m.summary.sessionId)).toEqual([a.reportId, b.reportId]);
  });

  it("existing call sites still create sessions started by the user", () => {
    const session = appStore.getState().createSession("claude", CWD);
    const state = appStore.getState().sessions.find((s) => s.id === session?.id);
    expect(state?.startedBy).toBe("user");
    expect(typeof state?.startedAt).toBe("number");
  });
});

// ---- K3: summary text --------------------------------------------------------

describe("SessionSummaryReporter summary text (K3)", () => {
  afterEach(() => _resetSessionSummaries());

  const TRANSCRIPT = "/home/u/.claude/projects/p/abc-123.jsonl";

  function textHarness(opts: { commits?: number; status?: RelayState["connectionStatus"] } = {}) {
    const sessions = createStore<{ sessions: SessionState[] }>(() => ({ sessions: [] }));
    const relay = createStore<RelaySlice>(() => ({ connectionStatus: opts.status ?? "connected", sessionOrgSettings: new Map() }));
    const sent: CliSessionSummaryMsg[] = [];
    const asked: TranscriptSummaryInput[] = [];
    let clock = 1_000;
    let reply: SummaryTextResult = { text: "Did the thing", origin: "agent", fallbackReason: null, prUrl: "https://github.com/acme/api/pull/3" };
    const reporter = new SessionSummaryReporter({
      send: (msg) => sent.push(msg),
      sessions,
      relay,
      isEnabled: () => true,
      getTicketForSession: () => undefined,
      now: () => clock,
      getAgentInfo: () => ({ agentSessionId: "abc-123", transcriptPath: TRANSCRIPT }),
      countCommits: async () => opts.commits ?? 0,
      summarize: async (input) => {
        asked.push(input);
        return reply;
      },
    });
    reporter.start();
    const add = () =>
      sessions.setState((prev) => ({
        sessions: [...prev.sessions, { id: "s1", driverName: "claude", displayName: "Claude Code", cwd: CWD, status: "running", startedAt: 1_000, modelId: "claude-opus-5-5" }],
      }));
    const detect = (enabled: boolean | undefined) =>
      relay.setState((prev) => ({
        sessionOrgSettings: new Map(prev.sessionOrgSettings).set("s1", { ...org(), ...(enabled === undefined ? {} : { sessionSummariesEnabled: enabled }) }),
      }));
    const end = () => sessions.setState({ sessions: [] });
    return {
      reporter,
      sent,
      asked,
      relay,
      add,
      detect,
      end,
      advance: (ms: number) => (clock += ms),
      setReply: (r: SummaryTextResult) => (reply = r),
    };
  }

  it("asks the agent for a text when the org enabled summaries and the session ran long enough", async () => {
    const h = textHarness();
    h.add();
    h.detect(true);
    h.advance(10 * 60_000);
    h.end();
    expect(h.sent).toHaveLength(0);
    await h.reporter.whenIdle();
    expect(h.asked).toEqual([
      expect.objectContaining({ transcriptPath: TRANSCRIPT, agentSessionId: "abc-123", cwd: CWD, driver: "claude", model: "claude-opus-5-5", repoFullName: "acme/api" }),
    ]);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].summary).toMatchObject({ text: "Did the thing", textOrigin: "agent", prUrl: "https://github.com/acme/api/pull/3" });
  });

  it("sends the git-facts text when the agent did not answer (timeout fallback)", async () => {
    const h = textHarness();
    h.setReply({ text: "The claude agent worked in acme-api for 10 minutes", origin: "git", fallbackReason: "timeout", prUrl: null });
    h.add();
    h.detect(true);
    h.advance(10 * 60_000);
    h.end();
    await h.reporter.whenIdle();
    expect(h.sent[0].summary).toMatchObject({ textOrigin: "git" });
    expect(h.sent[0].summary).not.toHaveProperty("prUrl");
  });

  it("sends no text, and does not ask, when the org has summaries off or the relay is older", async () => {
    for (const enabled of [false, undefined]) {
      const h = textHarness();
      h.add();
      h.detect(enabled);
      h.advance(10 * 60_000);
      h.end();
      await h.reporter.whenIdle();
      expect(h.asked).toHaveLength(0);
      expect(h.sent).toHaveLength(1);
      expect(h.sent[0].summary).not.toHaveProperty("text");
      _resetSessionSummaries();
      h.reporter.stop();
    }
  });

  it("does not ask for a short session without commits, but does with a commit", async () => {
    const short = textHarness();
    short.add();
    short.detect(true);
    short.advance(60_000);
    short.end();
    await short.reporter.whenIdle();
    expect(short.asked).toHaveLength(0);
    expect(short.sent[0].summary).not.toHaveProperty("text");
    short.reporter.stop();

    const committed = textHarness({ commits: 1 });
    committed.add();
    committed.detect(true);
    committed.advance(60_000);
    committed.end();
    await committed.reporter.whenIdle();
    expect(committed.asked).toHaveLength(1);
    expect(committed.sent[0].summary.text).toBe("Did the thing");
  });

  it("never asks for a handed-off session", async () => {
    const h = textHarness({ commits: 5 });
    h.add();
    h.detect(true);
    h.advance(10 * 60_000);
    markSessionOutcome("s1", "handed_off");
    h.end();
    await h.reporter.whenIdle();
    expect(h.asked).toHaveLength(0);
    expect(h.sent[0].summary).toMatchObject({ outcome: "handed_off" });
    expect(h.sent[0].summary).not.toHaveProperty("text");
  });

  it("drops the summary when the relay disconnected while the agent wrote", async () => {
    const h = textHarness();
    h.add();
    h.detect(true);
    h.advance(10 * 60_000);
    h.end();
    h.relay.setState({ connectionStatus: "disconnected" });
    await h.reporter.whenIdle();
    expect(h.asked).toHaveLength(1);
    expect(h.sent).toHaveLength(0);
  });

  it("still sends the summary without text when summarising throws", async () => {
    const h = textHarness();
    h.setReply(undefined as unknown as SummaryTextResult);
    h.add();
    h.detect(true);
    h.advance(10 * 60_000);
    h.end();
    await h.reporter.whenIdle();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].summary).not.toHaveProperty("text");
  });

  it("flushes open sessions at shutdown without asking the agent", async () => {
    const h = textHarness();
    h.add();
    h.detect(true);
    h.advance(10 * 60_000);
    expect(h.reporter.flushOpenSessions()).toBe(1);
    await h.reporter.whenIdle();
    expect(h.asked).toHaveLength(0);
    expect(h.sent[0].summary).not.toHaveProperty("text");
  });
});
