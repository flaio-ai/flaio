// ---------------------------------------------------------------------------
// startOrchestrator() and handoff: the orchestrator session can never be
// handed off, and handoff_session is attached with the orchestrator's other
// tools (and detached with them). Uses a temp HOME: the orchestrator keeps its
// files under the Flaio config directory.
// ---------------------------------------------------------------------------

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HandoffSourceSession } from "../handoff/note-builder.js";

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-orch-handoff-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

async function load() {
  const orchestrator = await import("./index.js");
  const { orchestratorStore } = await import("./orchestrator-store.js");
  const handoff = await import("../handoff/index.js");
  const registry = await import("../mcp/tool-registry.js");
  const { appStore } = await import("../store/app-store.js");
  return { orchestrator, orchestratorStore, handoff, registry, appStore };
}

const source = (id: string): HandoffSourceSession => ({
  id,
  driverName: "claude",
  cwd: "/repo",
  status: "waiting_input",
  cols: 80,
  rows: 24,
  write: () => {},
  onRawData: () => () => {},
  getPlainText: () => [],
});

describe("startOrchestrator and handoff", () => {
  it("makes the orchestrator session impossible to hand off, from the tool and from the dialog", async () => {
    const { orchestrator, orchestratorStore, handoff } = await load();
    const deps = () => ({
      ...handoff.defaultHandoffDeps(),
      getSession: (id: string) => source(id),
      getStatus: () => "waiting_input" as const,
      isDirty: async () => false,
    });

    // Before the orchestrator module started, handoff knows no orchestrator session.
    orchestratorStore.setState({ phase: "running", sessionId: "session-1" });
    expect((await handoff.preflightHandoff(deps(), "session-1")).refusal).toBeNull();

    // Orchestrator disabled in the settings (the default): the wiring happens all the same.
    await orchestrator.startOrchestrator({ postNotification: async () => {} });
    expect((await handoff.preflightHandoff(deps(), "session-1")).refusal).toBe("source_is_orchestrator");
    expect((await handoff.preflightHandoff(deps(), "session-2")).refusal).toBeNull();
    await expect(handoff.runHandoff(deps(), "session-1", "claude")).rejects.toMatchObject({ code: "source_is_orchestrator" });

    // It follows the orchestrator session when Flaio restarts it under a new id.
    orchestratorStore.setState({ sessionId: "session-9" });
    expect((await handoff.preflightHandoff(deps(), "session-9")).refusal).toBe("source_is_orchestrator");
    expect((await handoff.preflightHandoff(deps(), "session-1")).refusal).toBeNull();

    orchestrator.stopOrchestrator();
    expect((await handoff.preflightHandoff(deps(), "session-9")).refusal).toBeNull();
    orchestratorStore.setState({ phase: "off", sessionId: null });
  });

  it("attaches handoff_session with the orchestrator's own tools and detaches it with them", async () => {
    const { orchestrator, registry } = await load();
    expect(registry.servableTools("orchestrator")).toEqual([]);

    await orchestrator.startOrchestrator({ postNotification: async () => {} });
    // What the orchestrator's MCP config names: no schedule tools (still pending), no team memory in this process.
    expect(registry.servableTools("orchestrator").sort()).toEqual(
      ["handoff_session", "list_sessions", "notify_user", "read_session", "send_to_session", "start_session", "stop_session"].sort(),
    );
    // Starting twice attaches nothing twice.
    await orchestrator.startOrchestrator({ postNotification: async () => {} });

    orchestrator.stopOrchestrator();
    expect(registry.servableTools("orchestrator")).toEqual([]);
    // Nothing was created for a disabled orchestrator.
    expect(fs.existsSync(path.join(home, ".config", "flaio"))).toBe(false);
  });

  it("a session started through the app tool deps is created as started by the orchestrator", async () => {
    const { orchestrator, appStore } = await load();
    const { ActivityLog } = await import("./activity-log.js");
    const calls: unknown[][] = [];
    const original = appStore.getState().createSession;
    appStore.setState({
      createSession: (...args) => {
        calls.push(args);
        return null;
      },
    });
    try {
      const deps = orchestrator.appToolDeps({
        log: new ActivityLog({ filePath: null }),
        notify: async () => {},
        lastActivityAt: () => null,
        expectExit: () => {},
      });
      expect(deps.createSession("claude", "/work/app")).toBeNull();
      expect(calls).toEqual([["claude", "/work/app", undefined, undefined, undefined, "orchestrator"]]);
    } finally {
      appStore.setState({ createSession: original });
    }
  });
});
