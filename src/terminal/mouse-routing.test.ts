import { describe, expect, it } from "vitest";
import {
  encodeMouse,
  parseSgrMouse,
  routeScrollKey,
  routeWheel,
  wheelDirection,
  type PaneRect,
} from "./mouse-routing.js";
import type { TerminalModes } from "./xterm-bridge.js";

const PLAIN: TerminalModes = {
  alternateScreen: false,
  mouseTracking: false,
  sgrMouse: false,
  applicationCursorKeys: false,
};

const PANE: PaneRect = { left: 24, top: 3, cols: 100, rows: 30 };

const wheelUp = { button: 64, x: 30, y: 10, release: false };
const wheelDown = { button: 65, x: 30, y: 10, release: false };

describe("parseSgrMouse", () => {
  it("parses a wheel report", () => {
    expect(parseSgrMouse("\x1b[<64;30;10M")).toEqual([wheelUp]);
  });

  it("parses every report in a chunk", () => {
    const events = parseSgrMouse("\x1b[<65;1;2M\x1b[<65;1;2M\x1b[<0;5;6m");
    expect(events).toHaveLength(3);
    expect(events[2]).toEqual({ button: 0, x: 5, y: 6, release: true });
  });

  it("finds nothing in ordinary input", () => {
    expect(parseSgrMouse("hello\x1b[A")).toEqual([]);
  });
});

describe("wheelDirection", () => {
  it("tells wheel up from wheel down", () => {
    expect(wheelDirection(wheelUp)).toBe(-1);
    expect(wheelDirection(wheelDown)).toBe(1);
  });

  it("ignores modifier keys held during the scroll", () => {
    expect(wheelDirection({ ...wheelUp, button: 64 + 4 })).toBe(-1);
    expect(wheelDirection({ ...wheelDown, button: 65 + 16 })).toBe(1);
  });

  it("is not triggered by clicks, drags or the horizontal wheel", () => {
    for (const button of [0, 1, 2, 3, 32, 35, 66, 67, 128]) {
      expect(wheelDirection({ ...wheelUp, button })).toBe(0);
    }
  });
});

describe("routeWheel", () => {
  it("scrolls Flaio's scrollback for an agent on the normal screen", () => {
    expect(routeWheel(wheelUp, PLAIN, PANE, 3)).toEqual({ type: "scrollback", lines: -3 });
    expect(routeWheel(wheelDown, PLAIN, PANE, 3)).toEqual({ type: "scrollback", lines: 3 });
  });

  it("hands the wheel to an agent that asked for mouse reports, in its own coordinates", () => {
    const modes = { ...PLAIN, alternateScreen: true, mouseTracking: true, sgrMouse: true };
    expect(routeWheel(wheelUp, modes, PANE, 3)).toEqual({ type: "write", data: "\x1b[<64;6;7M" });
    expect(routeWheel(wheelDown, modes, PANE, 3)).toEqual({ type: "write", data: "\x1b[<65;6;7M" });
  });

  it("keeps modifier bits when forwarding", () => {
    const modes = { ...PLAIN, mouseTracking: true, sgrMouse: true };
    const action = routeWheel({ ...wheelUp, button: 68 }, modes, PANE, 3);
    expect(action).toEqual({ type: "write", data: "\x1b[<68;6;7M" });
  });

  it("clamps a pointer outside the pane onto its edge", () => {
    const modes = { ...PLAIN, mouseTracking: true, sgrMouse: true };
    const overSidebar = routeWheel({ ...wheelUp, x: 2, y: 1 }, modes, PANE, 3);
    expect(overSidebar).toEqual({ type: "write", data: "\x1b[<64;1;1M" });
    const beyond = routeWheel({ ...wheelUp, x: 500, y: 500 }, modes, PANE, 3);
    expect(beyond).toEqual({ type: "write", data: "\x1b[<64;100;30M" });
  });

  it("uses the legacy encoding when the agent did not ask for SGR reports", () => {
    const modes = { ...PLAIN, mouseTracking: true };
    expect(routeWheel(wheelUp, modes, PANE, 3)).toEqual({
      type: "write",
      data: "\x1b[M" + String.fromCharCode(32 + 64, 32 + 6, 32 + 7),
    });
  });

  it("sends arrow keys to an alternate-screen agent that does not handle the mouse", () => {
    const modes = { ...PLAIN, alternateScreen: true };
    expect(routeWheel(wheelUp, modes, PANE, 3)).toEqual({ type: "write", data: "\x1b[A\x1b[A\x1b[A" });
    expect(routeWheel(wheelDown, modes, PANE, 2)).toEqual({ type: "write", data: "\x1b[B\x1b[B" });
    const appKeys = { ...modes, applicationCursorKeys: true };
    expect(routeWheel(wheelUp, appKeys, PANE, 1)).toEqual({ type: "write", data: "\x1bOA" });
  });

  it("does nothing for mouse events that are not the wheel", () => {
    const modes = { ...PLAIN, mouseTracking: true, sgrMouse: true };
    expect(routeWheel({ ...wheelUp, button: 0 }, modes, PANE, 3)).toBeNull();
    expect(routeWheel({ ...wheelUp, button: 0 }, PLAIN, PANE, 3)).toBeNull();
  });
});

describe("encodeMouse", () => {
  it("caps legacy coordinates at what one byte can carry", () => {
    expect(encodeMouse(64, 300, 5, false)).toBe("\x1b[M" + String.fromCharCode(96, 255, 37));
  });
});

describe("routeScrollKey", () => {
  it("scrolls the scrollback on the normal screen", () => {
    expect(routeScrollKey(PLAIN)).toBe("scrollback");
  });

  it("forwards the key on the alternate screen, where there is no scrollback", () => {
    expect(routeScrollKey({ ...PLAIN, alternateScreen: true })).toBe("forward");
  });
});
