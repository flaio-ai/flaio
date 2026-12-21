import { afterEach, describe, expect, it } from "vitest";
import { chunkSnapshot, untrackedModeSequences } from "./terminal-snapshot.js";
import { XtermBridge } from "./xterm-bridge.js";

const COLS = 80;
const ROWS = 12;
const FULL_SCREEN_START = "\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[?2004h\x1b[?25l";
const INPUT_BAR = `\x1b[11;1H${"─".repeat(COLS)}\x1b[12;1H> type a message`;
const spinnerTick = (n: number): string => `\x1b[9;1H\x1b[2KPuttering… ${n}s · ↓ ${n * 13} tokens`;

const bridges: XtermBridge[] = [];

function bridge(): XtermBridge {
  const b = new XtermBridge(COLS, ROWS, 500);
  bridges.push(b);
  return b;
}

function write(target: XtermBridge, data: string): void {
  expect(target.writeSync(data)).toBe(true);
}

function row(target: XtermBridge, y: number): string {
  return (target.extractPlainText(ROWS)[y] ?? "").trimEnd();
}

function fullScreenAgent(ticks: number): { agent: XtermBridge; output: string[] } {
  const agent = bridge();
  const output = [FULL_SCREEN_START, "\x1b[1;1HTranscript line", INPUT_BAR, ...Array.from({ length: ticks }, (_, n) => spinnerTick(n))];
  output.forEach((chunk) => write(agent, chunk));
  return { agent, output };
}

afterEach(() => {
  bridges.splice(0).forEach((b) => b.dispose());
});

describe("chunkSnapshot", () => {
  it("keeps a short snapshot in one chunk", () => {
    expect(chunkSnapshot("a\r\nb\r\nc", 100)).toEqual(["a\r\nb\r\nc"]);
  });

  it("splits only between lines and keeps every byte", () => {
    const snapshot = "aaaa\r\nbbbb\r\ncccc\r\ndd";
    const chunks = chunkSnapshot(snapshot, 12);
    expect(chunks).toEqual(["aaaa\r\nbbbb\r\n", "cccc\r\ndd"]);
    expect(chunks.join("")).toBe(snapshot);
  });

  it("sends a line longer than the limit whole", () => {
    expect(chunkSnapshot("x".repeat(20), 8)).toEqual(["x".repeat(20)]);
  });

  it("cuts a long snapshot into chunks under the limit", () => {
    const snapshot = Array.from({ length: 5_000 }, (_, n) => `line ${n}\r\n`).join("");
    const chunks = chunkSnapshot(snapshot, 1_000);
    expect(chunks.join("")).toBe(snapshot);
    expect(chunks.every((chunk) => chunk.length <= 1_000)).toBe(true);
    expect(chunks.every((chunk) => chunk.endsWith("\r\n"))).toBe(true);
  });

  it("returns a single empty chunk for an empty snapshot", () => {
    expect(chunkSnapshot("", 8)).toEqual([""]);
  });
});

describe("untrackedModeSequences", () => {
  it("adds SGR mouse and a hidden cursor, which the serializer leaves out", () => {
    expect(untrackedModeSequences({ sgrMouse: true, cursorVisible: false })).toBe("\x1b[?1006h\x1b[?25l");
    expect(untrackedModeSequences({ sgrMouse: false, cursorVisible: true })).toBe("");
  });
});

describe("XtermBridge.snapshot", () => {
  it("restores what a raw output tail loses: the input bar and the full-screen modes", () => {
    const { agent, output } = fullScreenAgent(400);

    const fromTail = bridge();
    output.slice(-50).forEach((chunk) => write(fromTail, chunk));
    expect(row(fromTail, 11)).toBe("");
    expect(fromTail.modes.alternateScreen).toBe(false);

    const viewer = bridge();
    chunkSnapshot(agent.snapshot(), 64).forEach((chunk) => write(viewer, chunk));
    expect(row(viewer, 0)).toBe("Transcript line");
    expect(row(viewer, 8)).toBe(row(agent, 8));
    expect(row(viewer, 11)).toBe("> type a message");
    expect(viewer.modes).toEqual(agent.modes);
    expect(viewer.modes).toMatchObject({ alternateScreen: true, mouseTracking: true, sgrMouse: true });
    expect(viewer.cursorVisible).toBe(false);
    expect([viewer.cursorX, viewer.cursorY]).toEqual([agent.cursorX, agent.cursorY]);
  });

  it("clears whatever the viewer already shows before drawing", () => {
    const { agent } = fullScreenAgent(3);
    const viewer = bridge();
    write(viewer, "\x1b[?1000hstale text from an earlier replay");
    write(viewer, agent.snapshot());
    expect(viewer.extractPlainText().join("\n")).not.toContain("stale text");
    expect(row(viewer, 11)).toBe("> type a message");
  });

  it("leaves out the hidden history behind a full-screen agent", () => {
    const agent = bridge();
    Array.from({ length: 300 }, (_, n) => `history line ${n}\r\n`).forEach((line) => write(agent, line));
    write(agent, FULL_SCREEN_START + INPUT_BAR);

    const snapshot = agent.snapshot();
    expect(snapshot).not.toContain("history line 100");
    expect(snapshot.length).toBeLessThan(4_000);

    const viewer = bridge();
    write(viewer, snapshot);
    expect(row(viewer, 11)).toBe("> type a message");
  });

  it("never replays OSC, DCS, C1 or query sequences the agent printed", () => {
    const agent = bridge();
    write(agent, "\x1b]52;c;c2VjcmV0\x07\x1b]0;stolen title\x07\x1b]8;;https://evil.example\x07link\x1b]8;;\x07");
    write(agent, "\x1bP+q544e\x1b\\\x9b31m\x1b[5n\x1b[6n\x1b[c visible text");

    const snapshot = agent.snapshot();
    expect(snapshot).toContain("visible text");
    expect(snapshot).not.toMatch(/\x1b\]|\x1bP|\x1b\[[0-9]*n|\x1b\[c|[\x80-\x9f]/);
    expect(snapshot).not.toContain("c2VjcmV0");
    expect(snapshot).not.toContain("evil.example");
  });

  it("keeps the normal screen's history and modes for a shell session", () => {
    const shell = bridge();
    write(shell, "\x1b[?2004h");
    Array.from({ length: 30 }, (_, n) => `line ${n}\r\n`).forEach((line) => write(shell, line));
    write(shell, "$ ");

    const viewer = bridge();
    write(viewer, shell.snapshot());
    expect(viewer.modes.alternateScreen).toBe(false);
    expect(viewer.extractPlainText()).toEqual(shell.extractPlainText());
    expect(viewer.cursorVisible).toBe(true);
  });
});
