import { EventEmitter } from "node:events";
import React from "react";
import { render } from "ink";
import { describe, expect, it } from "vitest";
import { BaseDriver, type AgentStatus, type ModelInfo, type SpawnConfig } from "../agents/drivers/base-driver.js";
import { HandoffError, type HandoffResult } from "./handoff.js";
import { HandoffDialog } from "./handoff-dialog.js";

class StubDriver extends BaseDriver {
  readonly command: string;
  constructor(
    readonly name: string,
    readonly displayName: string,
    private installed: boolean,
    private models: ModelInfo[],
  ) {
    super();
    this.command = name;
  }
  async checkInstalled(): Promise<boolean> {
    return this.installed;
  }
  protected defaultModels(): ModelInfo[] {
    return this.models;
  }
  override listModels(): ModelInfo[] {
    return this.models;
  }
  buildSpawnArgs(): SpawnConfig {
    return { command: this.command, args: [] };
  }
  buildResumeArgs(): SpawnConfig {
    return { command: this.command, args: [] };
  }
  buildContinueArgs(): SpawnConfig {
    return { command: this.command, args: [] };
  }
  detectStatus(): AgentStatus {
    return "waiting_input";
  }
}

class FakeStdout extends EventEmitter {
  columns = 100;
  rows = 40;
  isTTY = true;
  last = "";
  write(data: string): boolean {
    this.last = data;
    return true;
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

const tick = (ms = 30): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function mount(props: Partial<React.ComponentProps<typeof HandoffDialog>> = {}) {
  const stdout = new FakeStdout();
  const stdin = new FakeStdin();
  const calls: { driver: string; model: string | null; stopSource: boolean }[] = [];
  let closed = 0;
  const app = render(
    <HandoffDialog
      sourceSessionId="session-1"
      onClose={() => {
        closed++;
      }}
      drivers={[
        new StubDriver("claude", "Claude Code", false, []),
        new StubDriver("codex", "Codex CLI", true, [{ id: "gpt-x", displayName: "GPT X" }]),
      ]}
      preflight={async () => ({ refusal: null, dirty: true, agentCanWriteNote: true })}
      handoff={async (_source, driver, model, options): Promise<HandoffResult> => {
        calls.push({ driver, model, stopSource: options.stopSource });
        return {
          sessionId: "new-1",
          note: { summary: "s", done: [], remaining: [], filesTouched: [], decisions: [], openQuestions: [], source: { driver: "claude", model: null, sessionId: "session-1" } },
          origin: "agent",
          fallbackReason: null,
          warnings: ["uncommitted_changes"],
          sourceStopped: options.stopSource,
        };
      }}
      {...props}
    />,
    { stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, debug: true, exitOnCtrlC: false, patchConsole: false },
  );
  return { app, stdout, stdin, calls, closed: () => closed };
}

describe("HandoffDialog", () => {
  it("picks an installed agent and a model, warns about the shared tree, and hands off", async () => {
    const { app, stdout, stdin, calls, closed } = mount();
    await tick();
    expect(stdout.last).toContain("Hand off to…");
    expect(stdout.last).toContain("Claude Code (not installed)");
    expect(stdout.last).toContain("▸ Codex CLI");

    stdin.press("\r");
    await tick();
    expect(stdout.last).toContain("▸ Agent default");
    stdin.press("\x1b[B");
    await tick();
    expect(stdout.last).toContain("▸ GPT X");
    stdin.press("\r");
    await tick();
    expect(stdout.last).toContain("[ ] Stop this session after the handoff");
    expect(stdout.last).toContain("uncommitted changes");
    stdin.press(" ");
    await tick();
    expect(stdout.last).toContain("[x] Stop this session after the handoff");

    stdin.press("\r");
    await tick();
    expect(calls).toEqual([{ driver: "codex", model: "gpt-x", stopSource: true }]);
    expect(stdout.last).toContain("Handed off. The new session is open.");
    expect(closed()).toBe(0);
    stdin.press("\r");
    await tick();
    expect(closed()).toBe(1);
    app.unmount();
  });

  it("shows a refusal with its fixed text and closes on Esc", async () => {
    const { app, stdout, stdin, calls, closed } = mount({
      preflight: async () => ({ refusal: "source_waiting_permission", dirty: false, agentCanWriteNote: false }),
    });
    await tick();
    expect(stdout.last).toContain("waiting for a permission decision");
    stdin.press("\x1b");
    await tick(80);
    expect(closed()).toBe(1);
    expect(calls).toEqual([]);
    app.unmount();
  });

  it("Esc during the handoff aborts it and closes", async () => {
    let aborted = false;
    const { app, stdout, stdin, closed } = mount({
      handoff: (_source, _driver, _model, options) =>
        new Promise<HandoffResult>((_resolve, reject) => {
          options.signal.addEventListener("abort", () => {
            aborted = true;
            reject(new HandoffError("cancelled"));
          });
        }),
    });
    await tick();
    stdin.press("\r");
    await tick();
    stdin.press("\r");
    await tick();
    stdin.press("\r");
    await tick();
    expect(stdout.last).toContain("Preparing the handoff note");
    stdin.press("\x1b");
    await tick(80);
    expect(aborted).toBe(true);
    expect(closed()).toBe(1);
    app.unmount();
  });
});
