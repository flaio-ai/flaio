import type { TerminalModes } from "./xterm-bridge.js";

/** One SGR (DECSET 1006) mouse report: ESC [ < button ; x ; y M|m, 1-based coordinates. */
export interface SgrMouseEvent {
  button: number;
  x: number;
  y: number;
  release: boolean;
}

/** Where the agent's terminal pane sits on the host screen. */
export interface PaneRect {
  /** Columns to the left of the pane. */
  left: number;
  /** Rows above the pane. */
  top: number;
  cols: number;
  rows: number;
}

export type WheelAction =
  /** Scroll Flaio's own scrollback by this many lines (negative = up). */
  | { type: "scrollback"; lines: number }
  /** Send these bytes to the agent. */
  | { type: "write"; data: string };

export type ScrollKeyAction = "scrollback" | "forward";

const SGR_MOUSE = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;

const WHEEL_BIT = 64;
// X10 mouse encoding adds 32 to every value and fits it in one byte
const X10_OFFSET = 32;
const X10_MAX_COORD = 223;

/** Extract every SGR mouse report from a chunk of stdin. */
export function parseSgrMouse(data: string): SgrMouseEvent[] {
  const events: SgrMouseEvent[] = [];
  for (const match of data.matchAll(SGR_MOUSE)) {
    events.push({
      button: Number(match[1]),
      x: Number(match[2]),
      y: Number(match[3]),
      release: match[4] === "m",
    });
  }
  return events;
}

/**
 * -1 for wheel up, 1 for wheel down, 0 for anything else. Modifier bits
 * (shift/alt/ctrl) are ignored; horizontal wheel buttons are not scroll.
 */
export function wheelDirection(event: SgrMouseEvent): -1 | 0 | 1 {
  if ((event.button & WHEEL_BIT) === 0 || event.button >= 128) return 0;
  const which = event.button & 3;
  if (which === 0) return -1;
  if (which === 1) return 1;
  return 0;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Encode a mouse report the way the agent asked for it; coordinates are 1-based. */
export function encodeMouse(button: number, x: number, y: number, sgr: boolean): string {
  if (sgr) return `\x1b[<${button};${x};${y}M`;
  return (
    "\x1b[M" +
    String.fromCharCode(X10_OFFSET + button) +
    String.fromCharCode(X10_OFFSET + Math.min(x, X10_MAX_COORD)) +
    String.fromCharCode(X10_OFFSET + Math.min(y, X10_MAX_COORD))
  );
}

/**
 * Decide what a wheel tick over the agent pane does, the way a terminal
 * emulator would:
 *  - the agent asked for mouse reports → hand it the wheel event, with the
 *    coordinates translated into its own pane;
 *  - the agent is on the alternate screen (no scrollback to scroll) → send
 *    arrow keys, as terminals do for pagers ("alternate scroll");
 *  - otherwise → scroll Flaio's scrollback.
 */
export function routeWheel(
  event: SgrMouseEvent,
  modes: TerminalModes,
  pane: PaneRect,
  lines: number,
): WheelAction | null {
  const direction = wheelDirection(event);
  if (direction === 0) return null;

  if (modes.mouseTracking) {
    const x = clamp(event.x - pane.left, 1, Math.max(1, pane.cols));
    const y = clamp(event.y - pane.top, 1, Math.max(1, pane.rows));
    return { type: "write", data: encodeMouse(event.button, x, y, modes.sgrMouse) };
  }

  if (modes.alternateScreen) {
    const intro = modes.applicationCursorKeys ? "\x1bO" : "\x1b[";
    const key = intro + (direction < 0 ? "A" : "B");
    return { type: "write", data: key.repeat(lines) };
  }

  return { type: "scrollback", lines: direction * lines };
}

/**
 * Scroll keys (Ctrl+U/D, PageUp/Down, Shift+Up/Down) scroll Flaio's scrollback.
 * On the alternate screen there is none, so the key belongs to the agent.
 */
export function routeScrollKey(modes: TerminalModes): ScrollKeyAction {
  return modes.alternateScreen ? "forward" : "scrollback";
}
