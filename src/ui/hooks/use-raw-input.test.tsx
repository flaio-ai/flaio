import React from "react";
import { EventEmitter } from "node:events";
import { render } from "ink";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../agents/agent-session.js";
import { XtermBridge } from "../../terminal/xterm-bridge.js";
import type { SelectionUnit } from "../../terminal/selection.js";

const copied: string[] = [];
vi.mock("../../terminal/clipboard.js", () => ({
  copyToClipboard: (text: string) => copied.push(text),
}));

const { useRawInput } = await import("./use-raw-input.js");
const { noticeStore } = await import("../../store/notice-store.js");

/** The parts of AgentSession the hook uses, over a real terminal buffer. */
class FakeSession {
  readonly xterm = new XtermBridge(40, 5, 100);
  readonly written: string[] = [];
  readonly scrolled: number[] = [];
  write(data: string): void {
    this.written.push(data);
  }
  resize(): void {}
  scroll(lines: number): void {
    this.scrolled.push(lines);
    this.xterm.scrollLines(lines);
  }
  scrollToBottom(): void {
    this.xterm.scrollToBottom();
  }
  getTerminalModes() {
    return this.xterm.modes;
  }
  beginSelection(row: number, col: number, unit: SelectionUnit): void {
    this.xterm.beginSelection(row, col, unit);
  }
  dragSelection(row: number, col: number): void {
    this.xterm.dragSelection(row, col);
  }
  clearSelection(): void {
    this.xterm.clearSelection();
  }
  getSelectionText(): string {
    return this.xterm.getSelectionText();
  }
}

class FakeStdin extends EventEmitter {
  isTTY = true;
  setRawMode(): this {
    return this;
  }
  setEncoding(): this {
    return this;
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }
  read(): null {
    return null;
  }
}

class FakeStdout extends EventEmitter {
  columns = 80;
  rows = 10;
  isTTY = true;
  write(): boolean {
    return true;
  }
}

// A 40x5 pane behind a 24-column sidebar and 3 rows of header
const PANE = { cols: 40, rows: 5, left: 24, top: 3 };

function Harness({ session }: { session: FakeSession }): null {
  useRawInput(session as unknown as AgentSession, true, PANE.cols, PANE.rows, PANE.left, PANE.top);
  return null;
}

describe("useRawInput", () => {
  let session: FakeSession;
  let stdin: FakeStdin;
  let instance: ReturnType<typeof render>;
  let stdoutWrite: ReturnType<typeof vi.spyOn>;

  const type = (data: string): boolean => stdin.emit("data", data);
  /** Mouse report at a pane cell (0-based row and column). */
  const mouse = (button: number, row: number, col: number, release = false): boolean =>
    type(`\x1b[<${button};${PANE.left + col + 1};${PANE.top + row + 1}${release ? "m" : "M"}`);

  beforeEach(async () => {
    copied.length = 0;
    // The hook turns focus reporting on by writing to the real stdout
    stdoutWrite = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    session = new FakeSession();
    session.xterm.writeSync("first line of output\r\nsecond line here\r\n");
    stdin = new FakeStdin();
    instance = render(<Harness session={session} />, {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: new FakeStdout() as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
  });

  afterEach(() => {
    instance.unmount();
    session.xterm.dispose();
    stdoutWrite.mockRestore();
  });

  it("copies what a plain drag selects, without Shift", () => {
    mouse(0, 0, 6);
    mouse(32, 1, 5);
    expect(copied).toEqual([]);
    mouse(0, 1, 5, true);
    expect(copied).toEqual(["line of output\nsecond"]);
    expect(noticeStore.getState().notice).toBe("Copied 2 lines");
    expect(session.written).toEqual([]);
  });

  it("ignores a drag that starts in the sidebar", () => {
    type("\x1b[<0;5;5M");
    type(`\x1b[<32;${PANE.left + 10};5M`);
    type(`\x1b[<0;${PANE.left + 10};5m`);
    expect(copied).toEqual([]);
    expect(session.xterm.getSelectionRows()).toBeNull();
  });

  it("selects a word on double click", () => {
    mouse(0, 1, 2);
    mouse(0, 1, 2, true);
    mouse(0, 1, 2);
    mouse(0, 1, 2, true);
    expect(copied).toEqual(["second"]);
  });

  it("drops the selection when a key is typed, and still sends the key", () => {
    mouse(0, 0, 0);
    mouse(32, 0, 4);
    mouse(0, 0, 4, true);
    expect(session.xterm.getSelectionRows()).not.toBeNull();
    type("x");
    expect(session.xterm.getSelectionRows()).toBeNull();
    expect(session.written).toEqual(["x"]);
  });

  it("sends Ctrl+U and Ctrl+D to the agent instead of scrolling", () => {
    type("\x15"); // what terminals send for Cmd+Backspace
    type("\x04");
    expect(session.written).toEqual(["\x15", "\x04"]);
    expect(session.scrolled).toEqual([]);
  });

  it("sends Cmd+Backspace from a kitty-protocol terminal (Warp) as Ctrl+U", () => {
    type("\x1b[127;9u");
    expect(session.written).toEqual(["\x15"]);
  });

  it("gives the agent legacy keys and keeps kitty-encoded shortcuts away from it", () => {
    type("\x1b[99;5u"); // Ctrl+C
    type("\x1b[116;5u"); // Ctrl+T: Flaio's
    type("\x1b[49;3u"); // Alt+1: Flaio's
    type("\x1b[?1u"); // the terminal's reply to Ink's protocol query
    expect(session.written).toEqual(["\x03"]);
  });

  it("still scrolls with the wheel, PageUp and Shift+Up", () => {
    mouse(64, 2, 2);
    type("\x1b[5~");
    type("\x1b[1;2A");
    type("\x1b[6~");
    expect(session.scrolled).toEqual([-3, -3, -3, 3]);
    expect(session.written).toEqual([]);
  });

  it("keeps Flaio's own shortcuts away from the agent", () => {
    type("\x14"); // Ctrl+T
    type("\x02"); // Ctrl+B
    expect(session.written).toEqual([]);
  });
});
