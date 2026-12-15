import type { PaneRect, SgrMouseEvent } from "./mouse-routing.js";

/** What a drag selects: single cells, whole words (double click) or whole rows (triple click). */
export type SelectionUnit = "char" | "word" | "line";

/** Columns `[start, end)` of one screen row that are selected. */
export type RowSelection = readonly [start: number, end: number];

/** The part of a session the mouse selects in. Rows and columns are 0-based pane cells. */
export interface SelectionTarget {
  beginSelection(row: number, col: number, unit: SelectionUnit): void;
  dragSelection(row: number, col: number): void;
  clearSelection(): void;
  getSelectionText(): string;
  scroll(lines: number): void;
}

// Characters that end a word on double click. Path and URL punctuation
// (/ . - _ : @ ~ = ? & % #) is left out on purpose, so those select whole.
const WORD_SEPARATORS = new Set([..."\"'`()[]{}<>|│,;"]);

function cellClass(char: string): "space" | "separator" | "word" {
  if (char.trim() === "") return "space";
  return WORD_SEPARATORS.has(char) ? "separator" : "word";
}

/**
 * Columns `[start, end)` of the word under `col`. `cells` holds one entry per
 * column; the second column of a double-width character is an empty string
 * and belongs to the character before it. A separator selects only itself.
 */
export function wordRangeAt(cells: readonly string[], col: number): RowSelection {
  if (cells.length === 0) return [0, 0];
  const at = Math.max(0, Math.min(col, cells.length - 1));
  // Start of the character that occupies this column
  let origin = at;
  while (origin > 0 && cells[origin] === "") origin--;
  const charEnd = (from: number): number => {
    let end = from + 1;
    while (end < cells.length && cells[end] === "") end++;
    return end;
  };

  const kind = cellClass(cells[origin] ?? " ");
  if (kind === "separator") return [origin, charEnd(origin)];

  let start = origin;
  while (start > 0) {
    let prev = start - 1;
    while (prev > 0 && cells[prev] === "") prev--;
    if (cellClass(cells[prev] ?? " ") !== kind) break;
    start = prev;
  }
  let end = charEnd(origin);
  while (end < cells.length && cellClass(cells[end] ?? " ") === kind) end = charEnd(end);
  return [start, end];
}

const MOTION_BIT = 32;
const WHEEL_BIT = 64;
const MULTI_CLICK_MS = 400;
const UNITS: SelectionUnit[] = ["char", "word", "line"];

/**
 * Turns left-button mouse reports into a text selection inside the agent pane,
 * the way a terminal emulator does it: drag to select, double click for a
 * word, triple click for a row, and the text is copied when the button is
 * released. Selecting never starts or reaches outside the pane, so the sidebar
 * and the rest of Flaio's chrome cannot end up in the copied text.
 */
export class SelectionGesture {
  private dragging: SelectionTarget | null = null;
  private lastPress = { time: 0, row: -1, col: -1, clicks: 0 };

  constructor(
    private readonly onCopy: (text: string) => void,
    private readonly now: () => number = Date.now,
  ) {}

  /** Returns true when the report was a left-button event (and so is used up). */
  handle(event: SgrMouseEvent, pane: PaneRect, target: SelectionTarget | null): boolean {
    if ((event.button & WHEEL_BIT) !== 0 || (event.button & 3) !== 0) return false;

    const row = event.y - pane.top - 1;
    const col = event.x - pane.left - 1;
    const inside = row >= 0 && row < pane.rows && col >= 0 && col < pane.cols;

    if (event.release) {
      const active = this.dragging;
      this.dragging = null;
      if (!active || active !== target) return true;
      const text = active.getSelectionText();
      if (text === "") active.clearSelection();
      else this.onCopy(text);
      return true;
    }

    if ((event.button & MOTION_BIT) !== 0) {
      const active = this.dragging;
      if (!active || active !== target) return true;
      // Dragging past the top or bottom edge scrolls, so a selection can be
      // longer than one screen.
      if (row < 0) active.scroll(-1);
      else if (row >= pane.rows) active.scroll(1);
      active.dragSelection(
        Math.max(0, Math.min(row, pane.rows - 1)),
        Math.max(0, Math.min(col, pane.cols - 1)),
      );
      return true;
    }

    // Button press
    this.dragging = null;
    target?.clearSelection();
    if (!target || !inside) {
      this.lastPress.clicks = 0;
      return true;
    }
    const time = this.now();
    const last = this.lastPress;
    const repeat =
      time - last.time <= MULTI_CLICK_MS && last.row === row && last.col === col;
    const clicks = repeat ? (last.clicks % UNITS.length) + 1 : 1;
    this.lastPress = { time, row, col, clicks };
    this.dragging = target;
    target.beginSelection(row, col, UNITS[clicks - 1] ?? "char");
    return true;
  }

  /** Forget a drag in progress (the pane changed under it). */
  cancel(): void {
    this.dragging = null;
  }
}
