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
 * Render one terminal row as a single ANSI-styled string, at most `maxWidth`
 * columns wide.
 */
export function spanLineToAnsi(line: SpanLine, maxWidth: number): string {
  let out = "";
  let remaining = maxWidth;
  for (const span of line) {
    if (remaining <= 0) break;
    if (span.text === "") continue;
    const text = truncateToWidth(span.text, remaining);
    if (text === "") break;
    remaining -= stringWidth(text);
    out += styleSpan(span, text);
  }
  return out;
}
