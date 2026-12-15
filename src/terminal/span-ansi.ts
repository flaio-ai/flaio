import chalk from "chalk";
import stringWidth from "string-width";
import type { Span, SpanLine } from "./screen-buffer.js";

// Default terminal colors for inverse rendering — when inverse is set
// but fg/bg are undefined, we need real values so the swap is visible
const DEFAULT_FG = "white";
const DEFAULT_BG = "black";

const segmenter = new Intl.Segmenter();

/** Cut `text` so it occupies at most `maxWidth` terminal columns. */
export function truncateToWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (stringWidth(text) <= maxWidth) return text;
  let out = "";
  let used = 0;
  for (const { segment } of segmenter.segment(text)) {
    const w = stringWidth(segment);
    if (used + w > maxWidth) break;
    out += segment;
    used += w;
  }
  return out;
}

function colorize(text: string, color: string, background: boolean): string {
  if (color.startsWith("#")) {
    return background ? chalk.bgHex(color)(text) : chalk.hex(color)(text);
  }
  if (color === "white") return background ? chalk.bgWhite(text) : chalk.white(text);
  if (color === "black") return background ? chalk.bgBlack(text) : chalk.black(text);
  return text;
}

function styleSpan(span: Span, text: string): string {
  let fg = span.fg;
  let bg = span.bg;

  if (span.inverse) {
    // Swap fg/bg, substituting defaults so the inverse is actually visible
    const realFg = fg ?? DEFAULT_FG;
    const realBg = bg ?? DEFAULT_BG;
    fg = realBg;
    bg = realFg;
  }

  // Same order Ink's <Text> applies its styles in
  let out = text;
  if (span.dim) out = chalk.dim(out);
  if (fg) out = colorize(out, fg, false);
  if (bg) out = colorize(out, bg, true);
  if (span.bold) out = chalk.bold(out);
  if (span.italic) out = chalk.italic(out);
  if (span.underline) out = chalk.underline(out);
  if (span.strikethrough) out = chalk.strikethrough(out);
  return out;
}

/**
 * How the cell under the cursor is styled: a solid block, like a terminal's
 * own block cursor. A cell that is already an inverse block gets its inverse
 * dropped instead, so the cursor still stands out from its neighbours.
 */
function cursorStyle(span: Span): Span {
  if (span.inverse && !span.fg && !span.bg) return { ...span, inverse: false };
  return { ...span, fg: DEFAULT_BG, bg: DEFAULT_FG, inverse: false, dim: false };
}

const BLANK: Span = {
  text: " ",
  fg: undefined,
  bg: undefined,
  bold: false,
  italic: false,
  underline: false,
  dim: false,
  inverse: false,
  strikethrough: false,
};

// Selected text: one fixed colour pair, readable on light and dark themes
const SELECTION_FG = "#ffffff";
const SELECTION_BG = "#2f5d9b";

function selectionStyle(span: Span): Span {
  return { ...span, fg: SELECTION_FG, bg: SELECTION_BG, inverse: false, dim: false };
}

type Decoration = "none" | "selected" | "cursor";

function decorate(span: Span, decoration: Decoration): Span {
  if (decoration === "cursor") return cursorStyle(span);
  if (decoration === "selected") return selectionStyle(span);
  return span;
}

/**
 * Style `text` (part of `span`, starting at column `startCol`), drawing the
 * cursor and the selection over the columns `decorationAt` names.
 */
function styleDecoratedSpan(
  span: Span,
  text: string,
  startCol: number,
  decorationAt: (col: number, width: number) => Decoration,
): string {
  let out = "";
  let run = "";
  let runDecoration: Decoration = "none";
  let col = startCol;
  for (const { segment } of segmenter.segment(text)) {
    const w = stringWidth(segment);
    // A zero-width segment (a combining mark) belongs to the cell before it
    const decoration: Decoration = w === 0 ? runDecoration : decorationAt(col, w);
    if (decoration !== runDecoration && run !== "") {
      out += styleSpan(decorate(span, runDecoration), run);
      run = "";
    }
    runDecoration = decoration;
    run += segment;
    col += w;
  }
  if (run !== "") out += styleSpan(decorate(span, runDecoration), run);
  return out;
}

/**
 * Render one terminal row as a single ANSI-styled string, at most `maxWidth`
 * columns wide. When `cursorX` is given, the cell in that column is drawn as
 * the cursor — also when it lies past the end of the row's text. `selection`
 * is a column range `[start, end)` drawn as selected text, likewise also over
 * the blank part of the row.
 */
export function spanLineToAnsi(
  line: SpanLine,
  maxWidth: number,
  cursorX?: number,
  selection?: readonly [number, number],
): string {
  const cursor =
    cursorX === undefined || cursorX < 0 || maxWidth <= 0
      ? undefined
      : Math.min(cursorX, maxWidth - 1);
  const selStart = selection ? Math.max(0, selection[0]) : 0;
  const selEnd = selection ? Math.min(selection[1], maxWidth) : 0;
  const hasSelection = selEnd > selStart;

  // A double-width character is under the cursor on either of its columns
  const decorationAt = (col: number, width: number): Decoration => {
    if (cursor !== undefined && cursor >= col && cursor < col + width) return "cursor";
    if (hasSelection && col >= selStart && col < selEnd) return "selected";
    return "none";
  };

  let out = "";
  let remaining = maxWidth;
  for (const span of line) {
    if (remaining <= 0) break;
    if (span.text === "") continue;
    const text = truncateToWidth(span.text, remaining);
    if (text === "") break;
    const startCol = maxWidth - remaining;
    const width = stringWidth(text);
    remaining -= width;
    const endCol = startCol + width;
    const decorated =
      (cursor !== undefined && cursor >= startCol && cursor < endCol) ||
      (hasSelection && selStart < endCol && selEnd > startCol);
    out += decorated
      ? styleDecoratedSpan(span, text, startCol, decorationAt)
      : styleSpan(span, text);
  }

  // The cursor and the selection also show in the blank area after the row's
  // (trimmed) text.
  const used = maxWidth - remaining;
  const blankEnd = Math.max(
    cursor !== undefined && cursor >= used ? cursor + 1 : used,
    hasSelection ? selEnd : used,
  );
  if (blankEnd > used) {
    out += styleDecoratedSpan(BLANK, " ".repeat(blankEnd - used), used, decorationAt);
  }
  return out;
}
