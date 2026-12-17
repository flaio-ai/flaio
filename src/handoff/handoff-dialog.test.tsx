import { EventEmitter } from "node:events";
import React from "react";
import { render } from "ink";
import { describe, expect, it, vi } from "vitest";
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

/**
 * Wait for Ink to have handled the input (a frame, a callback). Polled, not a
 * fixed sleep: on a loaded machine a key can still be queued after 30-80 ms,
 * and Ink holds a lone Esc briefly to tell it from an escape sequence.
 */
const settle = (check: () => void): Promise<void> => vi.waitFor(check, { timeout: 5000, interval: 10 });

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
    const see = (text: string) => settle(() => expect(stdout.last).toContain(text));
    await see("Claude Code (not installed)"); // the install checks have resolved
    expect(stdout.last).toContain("Hand off to…");
    expect(stdout.last).toContain("▸ Codex CLI");

    stdin.press("\r");
    await see("▸ Agent default");
    stdin.press("\x1b[B");
    await see("▸ GPT X");
    stdin.press("\r");
    await see("[ ] Stop this session after the handoff");
    await see("uncommitted changes");
    stdin.press(" ");
    await see("[x] Stop this session after the handoff");

    stdin.press("\r");
    await see("Handed off. The new session is open.");
    expect(calls).toEqual([{ driver: "codex", model: "gpt-x", stopSource: true }]);
    expect(closed()).toBe(0);
    stdin.press("\r");
    await settle(() => expect(closed()).toBe(1));
    app.unmount();
  });

  it("shows a refusal with its fixed text and closes on Esc", async () => {
    const { app, stdout, stdin, calls, closed } = mount({
      preflight: async () => ({ refusal: "source_waiting_permission", dirty: false, agentCanWriteNote: false }),
    });
    await settle(() => expect(stdout.last).toContain("waiting for a permission decision"));
    stdin.press("\x1b");
    await settle(() => expect(closed()).toBe(1));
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
    const see = (text: string) => settle(() => expect(stdout.last).toContain(text));
    await see("Claude Code (not installed)");
    stdin.press("\r");
    await see("▸ Agent default");
    stdin.press("\r");
    await see("Stop this session after the handoff");
    stdin.press("\r");
    await see("Preparing the handoff note");
    stdin.press("\x1b");
    await settle(() => expect(aborted).toBe(true));
    await settle(() => expect(closed()).toBe(1));
    app.unmount();
  });
});
