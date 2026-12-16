// One styled line of a list view, cut and padded to an exact width. Built as
// an ANSI string and drawn through <Transform> over a constant placeholder,
// so changing text (times, statuses) never reaches Ink's text measure cache
// (see terminal-view.tsx).

import stringWidth from "string-width";
import { truncateToWidth } from "../terminal/span-ansi.js";

export type Style = (text: string) => string;

export interface Segment {
  text: string;
  style?: Style;
}

export const seg = (text: string, style?: Style): Segment => ({ text, style });

/** Visible width of segments. */
export function segmentsWidth(segments: readonly Segment[]): number {
  return segments.reduce((w, s) => w + stringWidth(s.text), 0);
}

/**
 * Left segments then right segments, right-aligned, exactly `width` columns.
 * The left part is cut first (with "…") when both do not fit; the right part
 * is dropped entirely when even it does not fit.
 */
export function composeLine(left: readonly Segment[], width: number, right: readonly Segment[] = []): string {
  if (width <= 0) return "";
  let rightWidth = segmentsWidth(right);
  let rightParts = right;
  if (rightWidth > 0 && rightWidth + 2 > width) {
    rightParts = [];
    rightWidth = 0;
  }
  const leftMax = width - (rightWidth > 0 ? rightWidth + 1 : 0);
  let out = "";
  let used = 0;
  for (const segment of left) {
    const room = leftMax - used;
    if (room <= 0) break;
    const w = stringWidth(segment.text);
    let text = segment.text;
    if (w > room) text = room > 1 ? `${truncateToWidth(text, room - 1)}…` : truncateToWidth(text, room);
    const tw = stringWidth(text);
    out += segment.style ? segment.style(text) : text;
    used += tw;
    if (tw < w) break;
  }
  const gap = width - used - rightWidth;
  out += " ".repeat(Math.max(0, gap));
  for (const segment of rightParts) out += segment.style ? segment.style(segment.text) : segment.text;
  return out;
}

/** "now", "3m", "2h", "4d": how long ago `at` was. */
export function ago(at: number, now: number): string {
  const s = Math.max(0, Math.floor((now - at) / 1000));
  if (s < 45) return "now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}
