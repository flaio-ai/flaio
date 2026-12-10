import React from "react";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { render } from "ink";
import { orchestratorStore } from "../../orchestrator/orchestrator-store.js";
import type { SessionState } from "../../store/app-store.js";
import { stripAnsi } from "../../strip-ansi.js";
import { Sidebar } from "./sidebar.js";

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

async function draw(sessions: SessionState[], activeSessionId: string | null = null): Promise<FakeStdout> {
  const stdout = new FakeStdout();
  const instance = render(<Sidebar sessions={sessions} activeSessionId={activeSessionId} width={24} detectedAgents={[]} />, {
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
    expect(pos("3 Orchestrator")).toBeGreaterThan(-1);
    expect(pos("3 Orchestrator")).toBeLessThan(pos("1 app"));
    expect(pos("1 app")).toBeLessThan(pos("2 api"));
    expect(frame).not.toMatch(/workspace/);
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
});
