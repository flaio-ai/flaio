import { describe, expect, it } from "vitest";
import { SelectionGesture, wordRangeAt, type SelectionTarget } from "./selection.js";
import type { PaneRect } from "./mouse-routing.js";

const cells = (text: string): string[] => [...text];

describe("wordRangeAt", () => {
  it("selects the word under the column", () => {
    expect(wordRangeAt(cells("git commit now"), 5)).toEqual([4, 10]);
  });

  it("keeps paths and URLs whole", () => {
    const line = "see src/app.tsx:12 and https://flaio.ai/x?y=1 ok";
    expect(wordRangeAt(cells(line), 6)).toEqual([4, 18]);
    expect(wordRangeAt(cells(line), 30)).toEqual([23, 45]);
  });

  it("stops at quotes and brackets, which select alone", () => {
    const line = 'run("npm test")';
    expect(wordRangeAt(cells(line), 5)).toEqual([5, 8]);
    expect(wordRangeAt(cells(line), 3)).toEqual([3, 4]);
  });

  it("selects a run of blanks", () => {
    expect(wordRangeAt(cells("a   b"), 2)).toEqual([1, 4]);
  });

  it("treats both columns of a wide character as one cell", () => {
    // "世界 ok": each wide character is followed by its empty second column
    const wide = ["世", "", "界", "", " ", "o", "k"];
    expect(wordRangeAt(wide, 1)).toEqual([0, 4]);
    expect(wordRangeAt(wide, 3)).toEqual([0, 4]);
  });

  it("clamps a column past the end", () => {
    expect(wordRangeAt(cells("ab"), 9)).toEqual([0, 2]);
    expect(wordRangeAt([], 0)).toEqual([0, 0]);
  });
});

const PANE: PaneRect = { left: 24, top: 3, cols: 100, rows: 30 };

function fakeTarget(text = "copied") {
  const calls: string[] = [];
  const target: SelectionTarget = {
    beginSelection: (row, col, unit) => calls.push(`begin ${row},${col} ${unit}`),
    dragSelection: (row, col) => calls.push(`drag ${row},${col}`),
    clearSelection: () => calls.push("clear"),
    getSelectionText: () => text,
    scroll: (lines) => calls.push(`scroll ${lines}`),
  };
  return { target, calls };
}

const press = (x: number, y: number) => ({ button: 0, x, y, release: false });
const drag = (x: number, y: number) => ({ button: 32, x, y, release: false });
const release = (x: number, y: number) => ({ button: 0, x, y, release: true });

describe("SelectionGesture", () => {
  it("selects from press to release in pane coordinates and copies", () => {
    const copied: string[] = [];
    const gesture = new SelectionGesture((t) => copied.push(t));
    const { target, calls } = fakeTarget("hello");
    // Screen (25,4) is the pane's first cell: 24 sidebar columns, 3 header rows
    gesture.handle(press(25, 4), PANE, target);
    gesture.handle(drag(30, 6), PANE, target);
    gesture.handle(release(30, 6), PANE, target);
    expect(calls).toEqual(["clear", "begin 0,0 char", "drag 2,5"]);
    expect(copied).toEqual(["hello"]);
  });

  it("never starts a selection in the sidebar or the header", () => {
    const copied: string[] = [];
    const gesture = new SelectionGesture((t) => copied.push(t));
    const { target, calls } = fakeTarget();
    gesture.handle(press(10, 10), PANE, target);
    gesture.handle(drag(40, 12), PANE, target);
    gesture.handle(release(40, 12), PANE, target);
    gesture.handle(press(40, 2), PANE, target);
    gesture.handle(release(40, 2), PANE, target);
    expect(calls).toEqual(["clear", "clear"]);
    expect(copied).toEqual([]);
  });

  it("keeps a drag that leaves the pane inside it", () => {
    const gesture = new SelectionGesture(() => {});
    const { target, calls } = fakeTarget();
    gesture.handle(press(60, 10), PANE, target);
    gesture.handle(drag(5, 10), PANE, target); // over the sidebar
    expect(calls.at(-1)).toBe("drag 6,0");
    gesture.handle(drag(200, 10), PANE, target); // past the right edge
    expect(calls.at(-1)).toBe("drag 6,99");
  });

  it("scrolls when dragged past the top or bottom edge", () => {
    const gesture = new SelectionGesture(() => {});
    const { target, calls } = fakeTarget();
    gesture.handle(press(60, 10), PANE, target);
    gesture.handle(drag(60, 2), PANE, target);
    expect(calls.slice(-2)).toEqual(["scroll -1", "drag 0,35"]);
    gesture.handle(drag(60, 40), PANE, target);
    expect(calls.slice(-2)).toEqual(["scroll 1", "drag 29,35"]);
  });

  it("selects a word on double click and a line on triple click", () => {
    let time = 1000;
    const gesture = new SelectionGesture(() => {}, () => time);
    const { target, calls } = fakeTarget();
    const click = () => {
      gesture.handle(press(30, 8), PANE, target);
      gesture.handle(release(30, 8), PANE, target);
      time += 100;
    };
    click();
    click();
    click();
    expect(calls.filter((c) => c.startsWith("begin"))).toEqual([
      "begin 4,5 char",
      "begin 4,5 word",
      "begin 4,5 line",
    ]);
    time += 1000;
    click();
    expect(calls.at(-1)).toBe("begin 4,5 char");
  });

  it("clears instead of copying when a click selected nothing", () => {
    const copied: string[] = [];
    const gesture = new SelectionGesture((t) => copied.push(t));
    const { target, calls } = fakeTarget("");
    gesture.handle(press(30, 8), PANE, target);
    gesture.handle(release(30, 8), PANE, target);
    expect(calls).toEqual(["clear", "begin 4,5 char", "clear"]);
    expect(copied).toEqual([]);
  });

  it("leaves the wheel and other buttons to the caller", () => {
    const gesture = new SelectionGesture(() => {});
    const { target } = fakeTarget();
    expect(gesture.handle({ button: 64, x: 30, y: 8, release: false }, PANE, target)).toBe(false);
    expect(gesture.handle({ button: 2, x: 30, y: 8, release: false }, PANE, target)).toBe(false);
    expect(gesture.handle(press(30, 8), PANE, target)).toBe(true);
  });

  it("drops a drag when the session under it changes", () => {
    const copied: string[] = [];
    const gesture = new SelectionGesture((t) => copied.push(t));
    const first = fakeTarget();
    const second = fakeTarget();
    gesture.handle(press(30, 8), PANE, first.target);
    gesture.handle(drag(40, 9), PANE, second.target);
    gesture.handle(release(40, 9), PANE, second.target);
    expect(second.calls).toEqual([]);
    expect(copied).toEqual([]);
  });
});
