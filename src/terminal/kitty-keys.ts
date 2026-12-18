/**
 * Flaio turns on the kitty keyboard protocol (disambiguate flag) so that keys
 * legacy terminals cannot send at all, such as Cmd+Backspace in Warp, reach
 * it as `ESC [ codepoint ; modifiers u`. The agents in the PTYs never asked
 * for that protocol, so their keys are turned back into the bytes a legacy
 * terminal sends before they are written to the PTY.
 */

/** A kitty key: codepoint, optional alternates, modifiers, event type, text. */
const KITTY_KEY = /\x1b\[(\d+)(?::\d*)*(?:;(\d*)(?::\d+)?)?(?:;[\d:]*)?u/g;

/** The terminal's answer to the protocol query (`ESC [ ? flags u`). */
const KITTY_QUERY_REPLY = /\x1b\[\?\d*u/g;

const MODIFIER = { shift: 1, alt: 2, ctrl: 4, super: 8 } as const;

const ESCAPE = 27;
const ENTER = 13;
const TAB = 9;
const BACKSPACE = 127;

/** Delete to the start of the line: the readline key that macOS Cmd+Backspace means. */
const DELETE_LINE_START = "\x15";

interface Modifiers {
  shift: boolean;
  alt: boolean;
  ctrl: boolean;
  super: boolean;
}

/** Kitty sends modifiers as 1 + a bit mask; a missing field means none. */
export function parseModifiers(field: string | undefined): Modifiers {
  const mask = Math.max(Number(field || "1") - 1, 0);
  return {
    shift: (mask & MODIFIER.shift) !== 0,
    alt: (mask & MODIFIER.alt) !== 0,
    ctrl: (mask & MODIFIER.ctrl) !== 0,
    super: (mask & MODIFIER.super) !== 0,
  };
}

/** The control byte Ctrl+<char> sends in a legacy terminal, or null when there is none. */
export function controlByte(char: string): string | null {
  const code = char.toLowerCase().charCodeAt(0);
  if (char === " " || char === "@" || char === "2") return "\x00";
  if (char === "?") return "\x7f";
  if (code >= 0x61 && code <= 0x7a) return String.fromCharCode(code & 0x1f);
  if (code >= 0x5b && code <= 0x5f) return String.fromCharCode(code & 0x1f);
  return null;
}

function namedKey(codepoint: number, mods: Modifiers): string | null {
  if (codepoint === ESCAPE) return "\x1b";
  // Shift+Enter means "new line" to the agents; Alt+Enter is the legacy key they all read so.
  if (codepoint === ENTER) return mods.shift && !mods.ctrl ? "\x1b\r" : "\r";
  if (codepoint === TAB) return mods.shift ? "\x1b[Z" : "\t";
  if (codepoint === BACKSPACE) return mods.ctrl ? "\x08" : "\x7f";
  return null;
}

function characterKey(codepoint: number, mods: Modifiers): string {
  const char = String.fromCodePoint(codepoint);
  const typed = mods.shift ? char.toUpperCase() : char;
  return mods.ctrl ? (controlByte(char) ?? typed) : typed;
}

/** Kitty's own function keys (keypad, media, lone modifiers) sit in this private-use range. */
const KITTY_FUNCTION_KEYS = { first: 57344, last: 63743 } as const;
const LAST_CODEPOINT = 0x10ffff;

function hasLegacyBytes(codepoint: number): boolean {
  const kittyFunctionKey = codepoint >= KITTY_FUNCTION_KEYS.first && codepoint <= KITTY_FUNCTION_KEYS.last;
  return codepoint <= LAST_CODEPOINT && !kittyFunctionKey;
}

/** The bytes a legacy terminal sends for one kitty key; empty when it sends none. */
export function legacyKey(codepoint: number, mods: Modifiers): string {
  if (!hasLegacyBytes(codepoint)) return "";
  if (mods.super) return codepoint === BACKSPACE && !mods.ctrl && !mods.alt ? DELETE_LINE_START : "";
  const key = namedKey(codepoint, mods) ?? characterKey(codepoint, mods);
  const altPrefix = mods.alt && !(codepoint === ENTER && mods.shift) ? "\x1b" : "";
  return altPrefix + key;
}

/**
 * Terminal input with every kitty key replaced by its legacy bytes and the
 * protocol query reply removed. Legacy input passes through unchanged.
 */
export function toLegacyKeys(input: string): string {
  return input
    .replace(KITTY_QUERY_REPLY, "")
    .replace(KITTY_KEY, (_match, codepoint: string, modifiers: string | undefined) =>
      legacyKey(Number(codepoint), parseModifiers(modifiers)),
    );
}
