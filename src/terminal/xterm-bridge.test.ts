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

describe("XtermBridge text selection", () => {
  it("selects nothing on a click without a drag", () => {
    const b = create();
    write(b, "hello world\r\n");
    b.beginSelection(0, 2, "char");
    expect(b.getSelectionText()).toBe("");
    expect(b.getSelectionRows()).toBeNull();
  });

  it("selects the dragged cells, in either direction", () => {
    const b = create();
    write(b, "hello world\r\n");
    b.beginSelection(0, 2, "char");
    b.dragSelection(0, 7);
    expect(b.getSelectionText()).toBe("llo wo");
    expect(b.getSelectionRows()?.[0]).toEqual([2, 8]);
    b.beginSelection(0, 7, "char");
    b.dragSelection(0, 2);
    expect(b.getSelectionText()).toBe("llo wo");
  });

  it("joins rows with newlines and drops trailing blanks", () => {
    const b = create();
    write(b, "first\r\nsecond\r\nthird\r\n");
    b.beginSelection(0, 2, "char");
    b.dragSelection(2, 2);
    expect(b.getSelectionText()).toBe("rst\nsecond\nthi");
    expect(b.getSelectionRows()?.slice(0, 4)).toEqual([[2, 20], [0, 20], [0, 3], undefined]);
  });

  it("copies a wrapped line as one line", () => {
    const b = create(10, 5);
    write(b, "abcdefghijKLMNOPQRSTuv\r\nnext\r\n");
    b.beginSelection(0, 0, "char");
    b.dragSelection(3, 3);
    expect(b.getSelectionText()).toBe("abcdefghijKLMNOPQRSTuv\nnext");
  });

  it("selects words and lines", () => {
    const b = create(30, 5);
    write(b, "open src/app.tsx now\r\n");
    b.beginSelection(0, 8, "word");
    expect(b.getSelectionText()).toBe("src/app.tsx");
    b.dragSelection(0, 18);
    expect(b.getSelectionText()).toBe("src/app.tsx now");
    b.beginSelection(0, 8, "line");
    expect(b.getSelectionText()).toBe("open src/app.tsx now");
  });

  it("stays on the same text when new output scrolls the screen", () => {
    const b = create(20, 5);
    write(b, "one\r\ntwo\r\nthree\r\n");
    b.beginSelection(1, 0, "char");
    b.dragSelection(1, 2);
    expect(b.getSelectionRows()?.[1]).toEqual([0, 3]);
    write(b, "four\r\nfive\r\nsix\r\n");
    // The view followed the output down by two rows; "two" scrolled off the top
    expect(b.getSelectionText()).toBe("two");
    expect(b.getSelectionRows()?.every((row) => row === undefined)).toBe(true);
    b.scrollLines(-1);
    expect(b.getSelectionRows()?.[0]).toEqual([0, 3]);
  });

  it("stays on the same text while old scrollback is dropped", () => {
    // 100 lines of scrollback: keep writing until the oldest lines are trimmed
    const b = create(20, 5);
    for (let i = 0; i < 100; i++) write(b, `fill ${i}\r\n`);
    write(b, "TARGET\r\n");
    b.beginSelection(3, 0, "char");
    b.dragSelection(3, 5);
    expect(b.getSelectionText()).toBe("TARGET");
    for (let i = 0; i < 50; i++) write(b, `more ${i}\r\n`);
    expect(b.getSelectionText()).toBe("TARGET");
  });

  it("drops the selection once its text has left the scrollback", () => {
    const b = create(20, 5);
    write(b, "TARGET\r\n");
    b.beginSelection(0, 0, "char");
    b.dragSelection(0, 5);
    for (let i = 0; i < 200; i++) write(b, `more ${i}\r\n`);
    expect(b.getSelectionText()).toBe("");
    expect(b.getSelectionRows()).toBeNull();
  });

  it("works on the alternate screen", () => {
    const b = create();
    write(b, "\x1b[?1049h\x1b[Hfull screen app");
    b.beginSelection(0, 0, "char");
    b.dragSelection(0, 3);
    expect(b.getSelectionText()).toBe("full");
  });

  it("clears on resize and reports whether there was a selection", () => {
    const b = create();
    write(b, "hello\r\n");
    b.beginSelection(0, 0, "char");
    b.dragSelection(0, 3);
    b.resize(30, 5);
    expect(b.getSelectionRows()).toBeNull();
    expect(b.clearSelection()).toBe(false);
  });

  it("clamps cells outside the screen", () => {
    const b = create();
    write(b, "hello\r\n");
    b.beginSelection(-3, -3, "char");
    b.dragSelection(99, 99);
    expect(b.getSelectionRows()?.[0]).toEqual([0, 20]);
    expect(b.getSelectionRows()?.[4]).toEqual([0, 20]);
  });
});
