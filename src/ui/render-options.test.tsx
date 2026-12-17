import React from "react";
import { EventEmitter } from "node:events";
import xtermHeadless from "@xterm/headless";
import { render } from "ink";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSession, CursorState } from "../agents/agent-session.js";
import type { ScreenContent, Span } from "../terminal/screen-buffer.js";
import type { SessionState } from "../store/app-store.js";
import { TerminalView } from "./components/terminal-view.js";
import { TUI_RENDER_OPTIONS } from "./render-options.js";

const { Terminal } = xtermHeadless;

const COLS = 120;
const ROWS = 40;

function span(text: string): Span {
  return {
    text,
    fg: "#d0d0d0",
    bg: undefined,
    bold: false,
    italic: false,
    underline: false,
    dim: false,
    inverse: false,
    strikethrough: false,
  };
}

/** A screen full of text, as an agent mid-conversation leaves it. */
function screen(changed?: { row: number; text: string }): ScreenContent {
  return Array.from({ length: ROWS }, (_, y) => [
    span(changed?.row === y ? changed.text : `row ${y} `.padEnd(COLS - 10, "x")),
  ]);
}

class FakeSession extends EventEmitter {
  content = screen();
  getContent(): ScreenContent {
    return this.content;
  }
  getCursorState(): CursorState {
    return { x: 0, y: 0, visible: false };
  }
  getSelectionRows(): null {
    return null;
  }
  show(content: ScreenContent): void {
    this.content = content;
    this.emit("content", content, this.getCursorState());
  }
}

class FakeStdout extends EventEmitter {
  columns = COLS;
  rows = ROWS;
  isTTY = true;
  written: string[] = [];
  write(data: string): boolean {
    this.written.push(data);
    return true;
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 60));

/** What a terminal shows after receiving these bytes. */
async function replay(chunks: string[]): Promise<string[]> {
  // convertEol: a real tty turns the "\n" a program writes into "\r\n"
  const terminal = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true, convertEol: true });
  await new Promise<void>((resolve) => terminal.write(chunks.join(""), resolve));
  const lines: string[] = [];
  for (let y = 0; y < ROWS; y++) {
    lines.push(terminal.buffer.active.getLine(y)?.translateToString(true) ?? "");
  }
  terminal.dispose();
  return lines;
}

describe("TUI rendering", () => {
  let instance: ReturnType<typeof render> | undefined;

  afterEach(() => {
    instance?.unmount();
    instance = undefined;
  });

  async function mount(options: object): Promise<{ session: FakeSession; stdout: FakeStdout }> {
    const session = new FakeSession();
    const stdout = new FakeStdout();
    instance = render(
      <TerminalView
        session={session as unknown as AgentSession}
        sessionState={{ status: "running", interactive: true } as SessionState}
        width={COLS}
        height={ROWS}
      />,
      // interactive: Ink renders only the final frame when it detects CI (the CI env var), so
      // force the live, frame-by-frame mode a user's terminal gets.
      { ...options, stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false, interactive: true },
    );
    await tick();
    return { session, stdout };
  }

  it("writes only the row that changed, not the whole screen", async () => {
    const { session, stdout } = await mount(TUI_RENDER_OPTIONS);
    const fullFrame = stdout.written.join("").length;
    expect(fullFrame).toBeGreaterThan(COLS * ROWS * 0.8);

    stdout.written.length = 0;
    session.show(screen({ row: 17, text: "⠹ Thinking… (12s)" }));
    await tick();
    const update = stdout.written.join("").length;
    expect(update).toBeGreaterThan(0);
    expect(update).toBeLessThan(400);
  });

  it("leaves the same screen as a full redraw would", async () => {
    const steps = [
      { row: 17, text: "⠹ Thinking… (12s)" },
      { row: 0, text: "first row changed" },
      { row: ROWS - 1, text: "last row changed" },
      { row: 17, text: "" },
      { row: 5, text: "世界 wide characters and a longer line than before ".repeat(2) },
    ];

    const screens: string[][] = [];
    for (const incrementalRendering of [true, false]) {
      const { session, stdout } = await mount({ ...TUI_RENDER_OPTIONS, incrementalRendering });
      for (const step of steps) {
        session.show(screen(step));
        await tick();
      }
      screens.push(await replay(stdout.written));
      instance?.unmount();
      instance = undefined;
    }

    const [incremental, full] = screens;
    expect(incremental).toEqual(full);
    expect(incremental?.[5]).toContain("世界 wide characters");
    expect(incremental?.[17]).toMatch(/^row 17 x+$/);
  });
});
