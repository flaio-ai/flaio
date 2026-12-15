import React from "react";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "ink";

vi.mock("../hooks/use-update-check.js", () => ({ useUpdateCheck: () => null }));

import { settingsStore } from "../../store/settings-store.js";
import type { WorkspaceConfig } from "../../config/config.js";
import { stripAnsi } from "../../strip-ansi.js";
import { StatusBar, WorkspaceBadge } from "./status-bar.js";

class FakeStdout extends EventEmitter {
  columns = 120;
  rows = 10;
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

/** An unsigned token carrying a uid: the status bar only reads it for display. */
const tokenFor = (uid: string) =>
  `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify({ sub: uid })).toString("base64url")}.sig`;

const initialConfig = settingsStore.getState().config;
let unmount: (() => void) | null = null;

function setAccount(uid: string | null, workspace: WorkspaceConfig): void {
  const { config } = settingsStore.getState();
  settingsStore.setState({
    config: { ...config, relay: { ...config.relay, authToken: uid ? tokenFor(uid) : undefined }, workspace },
  });
}

async function draw(node: React.ReactElement): Promise<FakeStdout> {
  const stdout = new FakeStdout();
  const instance = render(node, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  unmount = () => instance.unmount();
  await new Promise((r) => setTimeout(r, 50));
  return stdout;
}

beforeEach(() => {
  settingsStore.setState({ config: initialConfig });
});

afterEach(() => {
  unmount?.();
  unmount = null;
  settingsStore.setState({ config: initialConfig });
});

describe("workspace in the status bar", () => {
  it("shows Personal for a signed-in user with no workspace chosen", async () => {
    setAccount("user_1", {});
    const out = await draw(<StatusBar activeSession={undefined} sessionCount={2} />);
    expect(out.last()).toContain("◆Personal | ");
    expect(out.last()).toContain("2 sessions");
  });

  it("shows the chosen org's name", async () => {
    setAccount("user_1", { id: "org_acme", name: "Acme", uid: "user_1" });
    const out = await draw(<StatusBar activeSession={undefined} sessionCount={0} />);
    expect(out.last()).toContain("◆Acme | ");
  });

  it("falls back to Personal when another account chose the org", async () => {
    setAccount("user_2", { id: "org_acme", name: "Acme", uid: "user_1" });
    const out = await draw(<WorkspaceBadge />);
    expect(out.last()).toContain("◆Personal");
    expect(out.last()).not.toContain("Acme");
  });

  it("shows nothing when signed out", async () => {
    setAccount(null, { id: "org_acme", name: "Acme", uid: "user_1" });
    const out = await draw(<StatusBar activeSession={undefined} sessionCount={1} />);
    expect(out.last()).not.toContain("◆");
    expect(out.last()).toContain("1 session");
  });

  it("follows a workspace switch while running", async () => {
    setAccount("user_1", {});
    const out = await draw(<WorkspaceBadge />);
    expect(out.last()).toContain("◆Personal");
    setAccount("user_1", { id: "org_zeta", name: "Zeta", uid: "user_1" });
    await new Promise((r) => setTimeout(r, 50));
    expect(out.last()).toContain("◆Zeta");
  });
});
