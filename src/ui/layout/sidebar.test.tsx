import React from "react";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { render } from "ink";
import { orchestratorStore } from "../../orchestrator/orchestrator-store.js";
import type { SessionState } from "../../store/app-store.js";
import { stripAnsi } from "../../strip-ansi.js";
import { Sidebar } from "./sidebar.js";
import { planLineFor } from "../session-plan.js";
import type { OrchestratorPlan } from "../../contracts/live-sessions.js";

/** A stdout Ink can render into; keeps the last frame. */
class FakeStdout extends EventEmitter {
  columns = 60;
  rows = 40;
  isTTY = false;
  frames: string[] = [];
  write(chunk: string): boolean {
    this.frames.push(chunk);
    return true;
  }
  last(): string {
    return stripAnsi(this.frames.at(-1) ?? "");
  }
}

const session = (id: string, patch: Partial<SessionState> = {}): SessionState => ({
  id,
  driverName: "claude",
  displayName: "Claude Code",
  cwd: "/work/app",
  status: "waiting_input",
  ...patch,
});

let unmount: (() => void) | null = null;

async function draw(
  sessions: SessionState[],
  activeSessionId: string | null = null,
  plan: { sessionId: string; plan: OrchestratorPlan } | null = null,
): Promise<FakeStdout> {
  const stdout = new FakeStdout();
  const instance = render(<Sidebar sessions={sessions} activeSessionId={activeSessionId} width={24} detectedAgents={[]} plan={plan} />, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  unmount = () => instance.unmount();
  await new Promise((r) => setTimeout(r, 50));
  return stdout;
}

afterEach(() => {
  unmount?.();
  unmount = null;
  orchestratorStore.setState({ phase: "off", sessionId: null, message: null, feedVisible: true, activity: [] });
});

describe("Sidebar", () => {
  it("shows agent, folder, status and activity per session, so two sessions in one repo differ", async () => {
    const out = await draw([
      session("session-1", { currentTool: "Edit", status: "waiting_permission" }),
      session("session-2", { driverName: "codex", detailedStatus: { state: "waiting_input", detail: "prompt" } }),
    ]);
    const frame = out.last();
    expect(frame).toMatch(/1 app\s+■/);
    expect(frame).toMatch(/claude · permission/);
    expect(frame).toMatch(/2 app\s+●/);
    expect(frame).toMatch(/codex · waiting/);
    // every line stays inside the 24-column sidebar
    for (const line of frame.split("\n")) expect(line.trimEnd().length).toBeLessThanOrEqual(24);
    // no orchestrator panel while the orchestrator is off
    expect(frame).not.toMatch(/Orchestrator/);
  });

  it("pins the orchestrator first and keeps every session's own number", async () => {
    const out = await draw([
      session("session-1"),
      session("session-2", { cwd: "/work/api" }),
      session("session-3", { isOrchestrator: true, cwd: "/cfg/orchestrator/workspace", status: "running", displayName: "Orchestrator (Claude Code)" }),
    ]);
    const frame = out.last();
    const pos = (text: string) => frame.indexOf(text);
    expect(pos("3 ◎ Orchestrator")).toBeGreaterThan(-1);
    expect(pos("3 ◎ Orchestrator")).toBeLessThan(pos("1 app"));
    expect(pos("1 app")).toBeLessThan(pos("2 api"));
    expect(frame).not.toMatch(/workspace/);
  });

  it("nests the sessions the orchestrator started under it and says who started them", async () => {
    const out = await draw([
      session("session-1", { cwd: "/work/site" }),
      session("session-2", { isOrchestrator: true, cwd: "/cfg/orchestrator/workspace", displayName: "Orchestrator (Claude Code)" }),
      session("session-3", { cwd: "/work/api", startedBy: "orchestrator", parentSessionId: "session-2", status: "running", currentTool: "Edit" }),
      session("session-4", { cwd: "/work/web", startedBy: "orchestrator", parentSessionId: "session-2" }),
      session("session-5", { cwd: "/work/docs", startedBy: "orchestrator", parentSessionId: "session-2" }),
      session("session-6", { cwd: "/work/tkt", startedBy: "job", jobId: "j1" }),
    ]);
    const frame = out.last();
    const pos = (text: string) => frame.indexOf(text);
    expect(pos("2 ◎ Orchestrator")).toBeGreaterThan(-1);
    // children follow the orchestrator, in store order, each marked and attributed
    expect(pos("2 ◎ Orchestrator")).toBeLessThan(pos("3 ↳ api"));
    expect(pos("3 ↳ api")).toBeLessThan(pos("4 ↳ web"));
    expect(pos("4 ↳ web")).toBeLessThan(pos("5 ↳ docs"));
    expect(pos("5 ↳ docs")).toBeLessThan(pos("1 site"));
    expect(frame).toMatch(/│ │3 ↳ api/); // indented one column under the orchestrator
    expect(frame).toMatch(/claude · Edit/);
    expect(frame).toMatch(/6 » tkt/);
    expect(frame).toMatch(/job · waiting/);
    for (const line of frame.split("\n")) expect(line.trimEnd().length).toBeLessThanOrEqual(24);
  });

  it("shows the orchestrator's latest actions, and hides them when toggled", async () => {
    const at = new Date(2026, 0, 2, 9, 7).getTime();
    orchestratorStore.setState({
      phase: "running",
      sessionId: "session-1",
      activity: Array.from({ length: 9 }, (_, i) => ({ at, text: `action-${i}`, level: i === 8 ? ("refused" as const) : ("info" as const) })),
    });
    const out = await draw([session("session-1", { isOrchestrator: true })]);
    let frame = out.last();
    expect(frame).toMatch(/Orchestrator\s+on/);
    expect(frame).toMatch(/09:07 action-8/);
    expect(frame).toMatch(/09:07 action-3/);
    expect(frame).not.toMatch(/action-2/); // only the last six
    expect(frame).toMatch(/Alt\+L hide/);

    orchestratorStore.getState().toggleFeed();
    await new Promise((r) => setTimeout(r, 50));
    frame = out.last();
    expect(frame).not.toMatch(/action-8/);
    expect(frame).toMatch(/Alt\+L activity/);

    // a new action replaces the rows in place once shown again
    orchestratorStore.getState().toggleFeed();
    orchestratorStore.getState().pushActivity({ at, text: "stop #4", level: "info" });
    await new Promise((r) => setTimeout(r, 50));
    frame = out.last();
    expect(frame).toMatch(/09:07 stop #4/);
    expect(frame).not.toMatch(/action-3/);
    for (const line of frame.split("\n")) expect(line.trimEnd().length).toBeLessThanOrEqual(24);
  });

  it("shows why the orchestrator is not running", async () => {
    orchestratorStore.setState({
      phase: "error",
      message: 'The gemini driver cannot run the orchestrator: it takes no MCP config on the command line. Set orchestrator.driver to "claude".',
    });
    const frame = (await draw([session("session-1")])).last();
    expect(frame).toMatch(/Orchestrator\s+error/);
    expect(frame).toMatch(/The gemini driver/);
    expect(frame).toMatch(/cannot run the/);
  });

  it("shows the orchestrator's plan in the tree: progress on ◎, the step on ↳, closed steps under them", async () => {
    const plan: OrchestratorPlan = {
      steps: [
        { id: "session-3", title: "Add login form", status: "running", childSessionId: "session-3" },
        { id: "session-4", title: "Fix flaky test", status: "blocked", childSessionId: "session-4" },
        { id: "gone", title: "Write docs", status: "done" },
      ],
      updatedAt: 1,
    };
    const out = await draw(
      [
        session("session-1", { cwd: "/work/site" }),
        session("session-2", { isOrchestrator: true, cwd: "/cfg/orchestrator/workspace" }),
        session("session-3", { cwd: "/work/api", startedBy: "orchestrator", parentSessionId: "session-2", status: "running" }),
        session("session-4", { cwd: "/work/web", startedBy: "orchestrator", parentSessionId: "session-2", status: "waiting_permission" }),
      ],
      null,
      { sessionId: "session-2", plan },
    );
    const frame = out.last();
    const pos = (text: string) => frame.indexOf(text);
    expect(frame).toContain("▰▱▱▱ 1/3 · 1 blocked");
    expect(frame).toContain("▸ Add login form");
    expect(frame).toContain("! Fix flaky test");
    expect(pos("✓ Write docs")).toBeGreaterThan(pos("! Fix flaky test"));
    expect(pos("✓ Write docs")).toBeLessThan(pos("1 site"));
    for (const line of frame.split("\n")) expect(line.trimEnd().length).toBeLessThanOrEqual(24);
  });

  it("keeps agent · activity when there is no plan, or for sessions outside it", () => {
    const plan: OrchestratorPlan = { steps: [{ id: "a", title: "t", status: "done", childSessionId: "a" }], updatedAt: 1 };
    expect(planLineFor("x", "plain", { sessionId: "o", plan })).toBeNull();
    expect(planLineFor("o", "orchestrator", null)).toBeNull();
    expect(planLineFor("o", "orchestrator", { sessionId: "o", plan: { steps: [], updatedAt: 1 } })).toBeNull();
    expect(planLineFor("b", "child", { sessionId: "o", plan })).toBeNull();
  });
});

describe("Sidebar: subagents", () => {
  it("shows one row per subagent under its session, inside the sidebar width", async () => {
    const stdout = new FakeStdout();
    const subagent = {
      id: "a1",
      parentSessionId: "session-1",
      type: "Explore",
      state: "working" as const,
      calls: 3,
      errors: 0,
      lastTool: "Read",
      lastSubject: "/work/app/src/a.ts",
      lastIo: "read" as const,
      startedAt: 0,
      endedAt: null,
      pulseUntil: null,
      recentCalls: [],
    };
    const instance = render(
      <Sidebar
        sessions={[session("session-1", { status: "running" }), session("session-2")]}
        activeSessionId={null}
        width={24}
        detectedAgents={[]}
        subagents={{ "session-1": { a1: subagent }, "session-2": { b1: { ...subagent, id: "b1", parentSessionId: "session-2", type: null, state: "done", lastTool: null, lastSubject: null } } }}
        now={0}
      />,
      { stdout: stdout as unknown as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false },
    );
    unmount = () => instance.unmount();
    await new Promise((r) => setTimeout(r, 50));
    const lines = stdout.last().split("\n");
    const first = lines.findIndex((l) => /1 app/.test(l));
    const row = lines.findIndex((l) => /● Explore Read/.test(l));
    const second = lines.findIndex((l) => /2 app/.test(l));
    const doneRow = lines.findIndex((l) => /✓ n\/a n\/a n\/a/.test(l));
    expect(first).toBeGreaterThanOrEqual(0);
    expect(row).toBeGreaterThan(first);
    expect(second).toBeGreaterThan(row);
    expect(doneRow).toBeGreaterThan(second);
    for (const line of lines) expect(line.trimEnd().length).toBeLessThanOrEqual(24);
  });
});
