import { afterEach, describe, expect, it } from "vitest";
import stringWidth from "string-width";
import { gridToSpans } from "./screen-buffer.js";
import { XtermBridge } from "./xterm-bridge.js";

let bridge: XtermBridge | undefined;

function create(cols = 20, rows = 5): XtermBridge {
  bridge = new XtermBridge(cols, rows, 100);
  return bridge;
}

function write(target: XtermBridge, data: string): void {
  // The tests read the buffer straight after writing
  expect(target.writeSync(data)).toBe(true);
}

afterEach(() => {
  bridge?.dispose();
  bridge = undefined;
});

describe("XtermBridge cursor visibility", () => {
  it("shows the cursor by default", () => {
    expect(create().cursorVisible).toBe(true);
  });

  it("follows DECTCEM hide and show", () => {
    const b = create();
    write(b, "\x1b[?25l");
    expect(b.cursorVisible).toBe(false);
    write(b, "\x1b[?25h");
    expect(b.cursorVisible).toBe(true);
  });

  it("reads the mode out of a combined sequence", () => {
    const b = create();
    write(b, "\x1b[?1049;25l");
    expect(b.cursorVisible).toBe(false);
  });

  it("is not confused by other private modes", () => {
    const b = create();
    write(b, "\x1b[?25l\x1b[?2004h\x1b[?1004h");
    expect(b.cursorVisible).toBe(false);
  });

  it("shows the cursor again after a full reset", () => {
    const b = create();
    write(b, "\x1b[?25l\x1bc");
    expect(b.cursorVisible).toBe(true);
  });

  it("tracks where the cursor is", () => {
    const b = create();
    write(b, "abc\r\nde");
    expect([b.cursorX, b.cursorY]).toEqual([2, 1]);
  });
});

describe("XtermBridge scrollback state", () => {
  it("reports when the viewport is scrolled back", () => {
    const b = create(20, 3);
    write(b, Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\r\n"));
    expect(b.isScrolledBack).toBe(false);
    b.scrollLines(-2);
    expect(b.isScrolledBack).toBe(true);
    b.scrollToBottom();
    expect(b.isScrolledBack).toBe(false);
  });

  it("cannot scroll back on the alternate screen", () => {
    const b = create(20, 3);
    write(b, Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\r\n"));
    write(b, "\x1b[?1049h");
    b.scrollLines(-2);
    expect(b.isScrolledBack).toBe(false);
  });
});

describe("XtermBridge modes", () => {
  it("starts with nothing set", () => {
    expect(create().modes).toEqual({
      alternateScreen: false,
      mouseTracking: false,
      sgrMouse: false,
      applicationCursorKeys: false,
    });
  });

  it("sees an agent that takes over the alternate screen and the mouse", () => {
    const b = create();
    write(b, "\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h");
    expect(b.modes).toMatchObject({ alternateScreen: true, mouseTracking: true, sgrMouse: true });
    write(b, "\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?1049l");
    expect(b.modes).toMatchObject({ alternateScreen: false, mouseTracking: false, sgrMouse: false });
  });

  it("sees application cursor keys", () => {
    const b = create();
    write(b, "\x1b[?1h");
    expect(b.modes.applicationCursorKeys).toBe(true);
  });
});

describe("XtermBridge.extractGrid", () => {
  it("keeps a row with double-width characters as wide as its columns", () => {
    const b = create(20, 2);
    write(b, "a日本b");
    const [line] = gridToSpans(b.extractGrid());
    const text = line?.map((s) => s.text).join("") ?? "";
    expect(text).toBe("a日本b");
    expect(stringWidth(text)).toBe(b.cursorX);
  });
});
