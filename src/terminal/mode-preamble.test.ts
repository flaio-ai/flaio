import { afterEach, describe, expect, it } from "vitest";
import { firstAlternateScreenToggle, modePreamble, replayWithModes, type ReplayModes } from "./mode-preamble.js";
import { XtermBridge } from "./xterm-bridge.js";

const DEFAULT_MODES: ReplayModes = {
  alternateScreen: false,
  mouseTrackingMode: "none",
  sgrMouse: false,
  applicationCursorKeys: false,
  applicationKeypad: false,
  bracketedPaste: false,
  sendFocus: false,
  cursorVisible: true,
};

const FULL_SCREEN_START = "\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[?2004h\x1b[?25l";

const frame = (n: number): string =>
  `\x1b[H${Array.from({ length: 40 }, (_, row) => `\x1b[${row + 1};1H line ${n}-${row} ${"x".repeat(100)}`).join("")}`;

const bridges: XtermBridge[] = [];

function bridge(): XtermBridge {
  const b = new XtermBridge(120, 40, 100);
  bridges.push(b);
  return b;
}

function write(target: XtermBridge, data: string): void {
  expect(target.writeSync(data)).toBe(true);
}

afterEach(() => {
  bridges.splice(0).forEach((b) => b.dispose());
});

describe("modePreamble", () => {
  it("is empty for a terminal in its default state", () => {
    expect(modePreamble(DEFAULT_MODES, "")).toBe("");
  });

  it("sets each mode the program turned on", () => {
    const preamble = modePreamble(
      {
        alternateScreen: true,
        mouseTrackingMode: "drag",
        sgrMouse: true,
        applicationCursorKeys: true,
        applicationKeypad: true,
        bracketedPaste: true,
        sendFocus: true,
        cursorVisible: false,
      },
      "",
    );
    expect(preamble).toBe("\x1b[?1049h\x1b[?1002h\x1b[?1006h\x1b[?1h\x1b=\x1b[?2004h\x1b[?1004h\x1b[?25l");
  });

  it.each([
    ["x10", "\x1b[?9h"],
    ["vt200", "\x1b[?1000h"],
    ["drag", "\x1b[?1002h"],
    ["any", "\x1b[?1003h"],
  ] as const)("maps %s mouse tracking to its DECSET", (mouseTrackingMode, sequence) => {
    expect(modePreamble({ ...DEFAULT_MODES, mouseTrackingMode }, "")).toBe(sequence);
  });

  it("starts on the normal screen when the replay itself enters the alternate screen", () => {
    expect(modePreamble({ ...DEFAULT_MODES, alternateScreen: true }, "prompt$ \x1b[?1049h")).toBe("");
  });

  it("starts on the alternate screen when the replay leaves it", () => {
    expect(modePreamble(DEFAULT_MODES, "frame\x1b[?1049lprompt$ ")).toBe("\x1b[?1049h");
  });
});

describe("firstAlternateScreenToggle", () => {
  it("is null when the text never switches screens", () => {
    expect(firstAlternateScreenToggle("\x1b[?1000h\x1b[?25l text")).toBeNull();
  });

  it("finds the first switch, also inside a combined sequence", () => {
    expect(firstAlternateScreenToggle("\x1b[?25;1049l then \x1b[?1049h")).toBe(false);
    expect(firstAlternateScreenToggle("\x1b[?47h")).toBe(true);
  });
});

describe("replayWithModes", () => {
  it("passes the chunks through when the session is gone", () => {
    expect(replayWithModes(["a", "b"], null)).toEqual(["a", "b"]);
  });

  it("adds no chunk when there is nothing to set", () => {
    expect(replayWithModes(["a"], DEFAULT_MODES)).toEqual(["a"]);
  });

  it("restores a full-screen agent's modes after its start-up switches left the replay window", () => {
    const agent = bridge();
    write(agent, FULL_SCREEN_START);
    const frames = Array.from({ length: 30 }, (_, n) => frame(n));
    frames.forEach((f) => write(agent, f));
    const replay = frames.slice(-5);

    const withoutPreamble = bridge();
    replay.forEach((chunk) => write(withoutPreamble, chunk));
    expect(withoutPreamble.replayModes.alternateScreen).toBe(false);
    expect(withoutPreamble.replayModes.mouseTrackingMode).toBe("none");

    const viewer = bridge();
    replayWithModes(replay, agent.replayModes).forEach((chunk) => write(viewer, chunk));
    expect(viewer.replayModes).toEqual(agent.replayModes);
    expect(viewer.replayModes).toMatchObject({
      alternateScreen: true,
      mouseTrackingMode: "vt200",
      sgrMouse: true,
      bracketedPaste: true,
      cursorVisible: false,
    });
  });

  it("ends in the agent's current modes when the replay switches back to the normal screen", () => {
    const agent = bridge();
    write(agent, FULL_SCREEN_START);
    const tail = [frame(1), "\x1b[?1000l\x1b[?1006l\x1b[?1049l\x1b[?25h", "prompt$ "];
    tail.forEach((chunk) => write(agent, chunk));

    const viewer = bridge();
    replayWithModes(tail, agent.replayModes).forEach((chunk) => write(viewer, chunk));
    expect(viewer.replayModes).toEqual(agent.replayModes);
    expect(viewer.replayModes.alternateScreen).toBe(false);
  });
});
