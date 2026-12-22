import React from "react";
import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { render } from "ink";
import { stripAnsi } from "../../strip-ansi.js";
import { ChoicePrompt } from "./choice-prompt.js";

class FakeStdout extends EventEmitter {
  columns = 80;
  rows = 30;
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

let unmount: (() => void) | null = null;
afterEach(() => unmount?.());

function mount() {
  const stdout = new FakeStdout();
  const stdin = new FakeStdin();
  const onAnswer = vi.fn();
  const app = render(<ChoicePrompt question="Board for this ticket" labels={["Jira · PAY", "Jira · PLAT"]} onAnswer={onAnswer} />, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  unmount = () => app.unmount();
  const shows = (text: string) => vi.waitFor(() => expect(stripAnsi(stdout.last)).toContain(text), { timeout: 5000, interval: 10 });
  return { stdin, onAnswer, shows };
}

it("moves with the arrows, wraps around and answers with the index", async () => {
  const { stdin, onAnswer, shows } = mount();
  await shows("? Board for this ticket\n  > Jira · PAY\n    Jira · PLAT");
  stdin.press("\u001b[B");
  await shows("  > Jira · PLAT");
  stdin.press("\r");
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledWith(1));
  stdin.press("\u001b[B");
  await shows("  > Jira · PAY\n");
});

it("answers null on Ctrl-C", async () => {
  const { stdin, onAnswer, shows } = mount();
  await shows("Board for this ticket");
  stdin.press("\u0003");
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledWith(null));
});
