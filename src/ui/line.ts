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

interface LeftFill {
  text: string;
  used: number;
  /** A segment was cut (or there is no room left): nothing more fits. */
  full: boolean;
}

const paint = (segment: Segment, text: string): string => (segment.style ? segment.style(text) : text);

/** The segment's text, cut with "…" to `room` columns when it is wider. */
function fitToRoom(text: string, room: number): string {
  if (stringWidth(text) <= room) return text;
  return room > 1 ? `${truncateToWidth(text, room - 1)}…` : truncateToWidth(text, room);
}

/** Left segments drawn into at most `maxWidth` columns, stopping at the first one that had to be cut. */
function fillLeft(left: readonly Segment[], maxWidth: number): LeftFill {
  return left.reduce<LeftFill>(
    (fill, segment) => {
      if (fill.full) return fill;
      const room = maxWidth - fill.used;
      if (room <= 0) return { ...fill, full: true };
      const text = fitToRoom(segment.text, room);
      const textWidth = stringWidth(text);
      return { text: fill.text + paint(segment, text), used: fill.used + textWidth, full: textWidth < stringWidth(segment.text) };
    },
    { text: "", used: 0, full: false },
  );
}

/**
 * Left segments then right segments, right-aligned, exactly `width` columns.
 * The left part is cut first (with "…") when both do not fit; the right part
 * is dropped entirely when even it does not fit.
 */
export function composeLine(left: readonly Segment[], width: number, right: readonly Segment[] = []): string {
  if (width <= 0) return "";
  const fullRightWidth = segmentsWidth(right);
  const rightFits = fullRightWidth === 0 || fullRightWidth + 2 <= width;
  const rightParts = rightFits ? right : [];
  const rightWidth = rightFits ? fullRightWidth : 0;
  const leftMax = width - (rightWidth > 0 ? rightWidth + 1 : 0);
  const filled = fillLeft(left, leftMax);
  const gap = width - filled.used - rightWidth;
  const rightText = rightParts.map((segment) => paint(segment, segment.text)).join("");
  return filled.text + " ".repeat(Math.max(0, gap)) + rightText;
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
