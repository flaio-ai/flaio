import { afterEach, describe, expect, it } from "vitest";
import { createStore } from "zustand/vanilla";
import type { AgentStatus } from "../agents/drivers/base-driver.js";
import { getDriver } from "../agents/agent-registry.js";
import { _clearHandoffRecords, runHandoff, type HandoffDeps } from "../handoff/handoff.js";
import type { BuiltHandoffNote, HandoffSourceSession } from "../handoff/note-builder.js";
import type { SessionState } from "../store/app-store.js";
import type { CliSessionSummaryMsg } from "./relay-protocol.js";
import type { OrgRepoSettings, RelayState } from "./relay-store.js";
import { wireSessionOutcomes } from "./session-outcomes.js";
import { _resetSessionSummaries, SessionSummaryReporter } from "./session-summary.js";

const ORG: OrgRepoSettings = {
  orgId: "org1",
  orgName: "Acme",
  repoId: "r1",
  repoName: "api",
  repoFullName: "acme/api",
  settings: {},
  enforced: {},
};

const NOTE: BuiltHandoffNote = {
  note: {
    summary: "Half way through the login fix.",
    done: [],
    remaining: ["Finish the fix"],
    filesTouched: [],
    decisions: [],
    openQuestions: [],
    source: { driver: "claude", model: null, sessionId: "source" },
  },
  origin: "machine",
  fallbackReason: null,
  evidence: {
    isGitRepo: false,
    branch: null,
    statusEntries: [],
    changedPaths: [],
    dirty: false,
    diffStat: null,
    recentCommits: [],
    plan: null,
    progress: null,
    screenTail: [],
  },
};

function setup() {
  const sessions = createStore<{ sessions: SessionState[] }>(() => ({
    sessions: [
      { id: "source", driverName: "claude", displayName: "Claude Code", cwd: "/repo", status: "waiting_input" },
      { id: "other", driverName: "claude", displayName: "Claude Code", cwd: "/repo", status: "running" },
    ],
  }));
  const relay = createStore<Pick<RelayState, "connectionStatus" | "sessionOrgSettings">>(() => ({
    connectionStatus: "connected",
    sessionOrgSettings: new Map([
      ["source", ORG],
      ["other", ORG],
      ["target", ORG],
    ]),
  }));
  const sent: CliSessionSummaryMsg[] = [];
  const reporter = new SessionSummaryReporter({
    send: (msg) => sent.push(msg),
    sessions,
    relay,
    isEnabled: () => true,
    getTicketForSession: () => undefined,
  });
  reporter.start();

  const close = (id: string) => sessions.setState((prev) => ({ sessions: prev.sessions.filter((s) => s.id !== id) }));
  const source: HandoffSourceSession = {
    id: "source",
    driverName: "claude",
    cwd: "/repo",
    status: "waiting_input" as AgentStatus,
    cols: 80,
    rows: 24,
    write: () => {},
    onRawData: () => () => {},
    getPlainText: () => [],
  };
  const driver = getDriver("claude");
  if (!driver) throw new Error("no claude driver");
  const target = Object.create(driver, { checkInstalled: { value: async () => true } }) as typeof driver;
  const deps: HandoffDeps = {
    getSession: (id) => (id === "source" ? source : null),
    getStatus: (id) => sessions.getState().sessions.find((s) => s.id === id)?.status ?? null,
    getModel: () => null,
    getDriver: (name) => (name === "claude" ? target : undefined),
    isOrchestratorSession: () => false,
    getTicketWorktree: () => null,
    appendTicketProgress: async () => {},
    startSession: async () => {
      sessions.setState((prev) => ({
        sessions: [...prev.sessions, { id: "target", driverName: "claude", displayName: "Claude Code", cwd: "/repo", status: "starting" }],
      }));
      return "target";
    },
    stopSession: close,
    buildNote: async () => NOTE,
    isDirty: async () => false,
  };
  return { deps, sent, close, reporter };
}

describe("wireSessionOutcomes", () => {
  afterEach(() => {
    _clearHandoffRecords();
    _resetSessionSummaries();
  });

  it("reports the source session of a handoff as handed_off, and only that session", async () => {
    const unwire = wireSessionOutcomes();
    const { deps, sent, close, reporter } = setup();

    const result = await runHandoff(deps, "source", "claude", { stopSource: true });
    expect(result.sourceStopped).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.summary).toMatchObject({ sessionId: "source", outcome: "handed_off", exitCode: null });

    // The new session and unrelated sessions end as usual.
    close("target");
    close("other");
    expect(sent.slice(1).map((m) => m.summary.outcome)).toEqual(["stopped", "stopped"]);

    reporter.stop();
    unwire();
  });

  it("leaves a source that keeps running alone, and stops marking once unwired", async () => {
    const unwire = wireSessionOutcomes();
    const first = setup();
    await runHandoff(first.deps, "source", "claude", { stopSource: false });
    expect(first.sent).toHaveLength(0);
    first.close("source");
    expect(first.sent[0]?.summary.outcome).toBe("stopped");
    first.reporter.stop();
    unwire();

    const second = setup();
    await runHandoff(second.deps, "source", "claude", { stopSource: true });
    expect(second.sent[0]?.summary.outcome).toBe("stopped");
    second.reporter.stop();
  });
});
