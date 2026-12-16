import React from "react";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { render } from "ink";
import type { TeamMemoryItem } from "../../contracts/supervisor.js";
import { contextTracker } from "../../memory/context-tracker.js";
import type { SessionState } from "../../store/app-store.js";
import { stripAnsi } from "../../strip-ansi.js";
import { MainPane } from "../layout/main-pane.js";
import { contextIndicatorText } from "./context-indicator.js";
import { ContextPanel } from "./context-panel.js";
import { contextRowText } from "../context-panel-model.js";
import { appStore } from "../../store/app-store.js";
import { ActiveContextPanel } from "./active-context-panel.js";

class FakeStdout extends EventEmitter {
  columns = 110;
  rows = 30;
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

class FakeStdin extends EventEmitter {
  isTTY = true;
  private queue: string[] = [];
  setEncoding(): void {}
  setRawMode(): void {}
  resume(): void {}
  pause(): void {}
  ref(): void {}
  unref(): void {}
  read(): string | null {
    return this.queue.shift() ?? null;
  }
  press(data: string): void {
    this.queue.push(data);
    this.emit("readable");
  }
}

let stdin = new FakeStdin();

const item = (id: string, title: string, extra: Partial<TeamMemoryItem> = {}): TeamMemoryItem => ({
  id,
  title,
  body: "b",
  scope: "repo",
  updatedAt: 1,
  ...extra,
});

let unmount: (() => void) | null = null;

async function draw(node: React.ReactElement): Promise<FakeStdout> {
  const stdout = new FakeStdout();
  stdin = new FakeStdin();
  const instance = render(node, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  unmount = () => instance.unmount();
  await new Promise((r) => setTimeout(r, 50));
  return stdout;
}

const tick = () => new Promise((r) => setTimeout(r, 50));

afterEach(() => {
  unmount?.();
  unmount = null;
  contextTracker.getState().clear();
  contextTracker.getState().closeDetail();
});

const state: SessionState = { id: "s1", driverName: "claude", displayName: "Claude Code", cwd: "/work/app", status: "running" };

describe("context indicator in the session header", () => {
  it("shows nothing for a session without team memory", async () => {
    const out = await draw(<MainPane session={null} sessionState={state} width={110} height={8} portalConnected={false} />);
    expect(out.last()).not.toContain("Context:");
    expect(contextIndicatorText(undefined)).toBeNull();
  });

  it("shows loaded and used counts and updates live from deliveries and citations", async () => {
    contextTracker.getState().touch("s1");
    const out = await draw(<MainPane session={null} sessionState={state} width={110} height={8} portalConnected={false} />);
    expect(out.last()).toContain("Context: 0 loaded · 0 used");
    contextTracker.getState().addLoaded("s1", [item("a", "A"), item("b", "B"), item("c", "C")]);
    await tick();
    expect(out.last()).toContain("Context: 3 loaded · 0 used");
    contextTracker.getState().recordUse("s1", ["b"], "cited", { why: "x" });
    await tick();
    expect(out.last()).toContain("Context: 3 loaded · 1 used");
  });
});

describe("context panel (Alt+K)", () => {
  it("lists loaded notes layered narrowest first, marks used and private ones, and the notes found by search", async () => {
    const s = contextTracker.getState();
    s.addLoaded("s1", [
      item("o", "Deploys freeze on Fridays", { scope: "org", layer: "org", kind: "decision" }),
      item("t", "On-call rota lives in PagerDuty", { scope: "team", layer: "team", visibility: "team", kind: "convention" }),
      item("r", "Use pnpm, not npm", { layer: "repo", kind: "convention" }),
      item("p", "Payments sandbox resets at midnight", { scope: "org", layer: "product", kind: "gotcha" }),
    ]);
    s.recordUse("s1", ["r"], "cited", { why: "ran pnpm install" });
    s.recordUse("s1", ["x"], "search", { items: [item("x", "Release notes go in CHANGELOG", { scope: "org", layer: "org" })] });
    const view = contextTracker.getState().sessions.s1;
    const out = await draw(<ContextPanel view={view} sessionName="Claude Code" width={100} maxRows={30} onClose={() => {}} />);
    const text = out.last();
    expect(text).toContain("Session context · Claude Code");
    expect(text).toContain("4 loaded · 2 used");
    const order = ["Use pnpm", "Payments sandbox", "On-call rota", "Deploys freeze"].map((t) => text.indexOf(t));
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(text).toMatch(/● repo +convention +Use pnpm, not npm +\(cited\)/);
    expect(text).toContain("“ran pnpm install”");
    expect(text).toMatch(/○ team +convention +private · On-call rota/);
    expect(text).toContain("Found by search");
    expect(text).toMatch(/● org +Release notes go in CHANGELOG +\(found by search\)/);
  });

  it("explains an empty session and a session without team memory", async () => {
    contextTracker.getState().touch("s1");
    const empty = await draw(<ContextPanel view={contextTracker.getState().sessions.s1} sessionName="A" width={90} maxRows={20} onClose={() => {}} />);
    expect(empty.last()).toContain("No team notes loaded yet");
    unmount?.();
    const none = await draw(<ContextPanel view={undefined} sessionName="A" width={90} maxRows={20} onClose={() => {}} />);
    expect(none.last()).toContain("Team memory is not connected to this session");
  });

  it("says how many rows did not fit", async () => {
    contextTracker.getState().addLoaded("s1", Array.from({ length: 30 }, (_, i) => item(`n${i}`, `Note ${i}`)));
    const out = await draw(<ContextPanel view={contextTracker.getState().sessions.s1} sessionName="A" width={90} maxRows={20} onClose={() => {}} />);
    expect(out.last()).toContain("20 more not shown");
  });

  it("closes on Esc", async () => {
    let closed = 0;
    await draw(<ContextPanel view={undefined} sessionName="A" width={90} maxRows={20} onClose={() => closed++} />);
    stdin.press("\u001b");
    for (let i = 0; i < 20 && closed === 0; i++) await tick();
    expect(closed).toBe(1);
  });

  it("shows the active session's panel the same as the panel itself, and Esc closes the list", async () => {
    appStore.setState({ sessions: [state] });
    contextTracker.getState().addLoaded("s1", [item("r", "Use pnpm, not npm", { layer: "repo", kind: "convention" })]);
    contextTracker.getState().toggleDetail();
    const direct = (await draw(<ContextPanel view={contextTracker.getState().sessions.s1} sessionName="Claude Code" width={100} maxRows={30} onClose={() => {}} />)).last();
    unmount?.();
    const active = await draw(<ActiveContextPanel sessionId="s1" columns={104} rows={30} />);
    expect(active.last()).toBe(direct);
    stdin.press("\u001b");
    for (let i = 0; i < 20 && contextTracker.getState().detailOpen; i++) await tick();
    expect(contextTracker.getState().detailOpen).toBe(false);
    appStore.setState({ sessions: [] });
  });

  it("keeps a row within its width", () => {
    const row = contextRowText({ id: "a", title: "x".repeat(300), layer: "repo", private: false }, undefined, 40);
    expect(row.length).toBeLessThanOrEqual(40);
  });
});
