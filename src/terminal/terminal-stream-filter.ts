// ---------------------------------------------------------------------------
// A teammate's live terminal output, filtered for a read-only watch. Colours,
// cursor movement and the modes drawing needs stay; what reaches beyond the
// screen goes: OSC other than https links (clipboard OSC 52, titles, colour
// queries), DCS and other string sequences, other mode changes (mouse,
// focus, bracketed paste), window operations, status and device reports
// (DSR, DA) and a full reset (RIS).
//
// Output arrives in chunks, and a sequence can be cut between two of them.
// The incomplete tail of a chunk is carried into the next one, so a
// sequence is always judged whole. Pure: the caller keeps the carry per stream.
//
// The output is cut into tokens in one pass (escape-tokens.ts) and only
// complete, allowed sequences are kept: a stray ESC, a CSI with a control
// byte inside or without a final byte, and a stray C1 control are dropped, so
// removing one sequence never joins its neighbours into another.
// ---------------------------------------------------------------------------

import { tokenizeTerminalText, type EscapeToken } from "./escape-tokens.js";

export interface FilteredChunk {
  /** Safe output to draw now. */
  output: string;
  /** Start of a sequence the next chunk completes. */
  carry: string;
}

/** Longest incomplete sequence carried over; a longer one is dropped (no legitimate output needs it). */
export const STREAM_CARRY_MAX = 4096;

/** Modes a watched screen needs to draw correctly (cursor, wrap, alternate screen, insert). */
const DRAWING_PRIVATE_MODES: ReadonlySet<string> = new Set(["7", "12", "25", "47", "1047", "1048", "1049"]);
const DRAWING_ANSI_MODES: ReadonlySet<string> = new Set(["4"]);
/** CSI finals that always make the terminal answer (DSR, DA, DECREQTPARM) or act on the window. */
const REPORTING_CSI_FINALS: ReadonlySet<string> = new Set(["n", "c", "t", "x"]);
/** With a private `>` or `?` prefix, these finals set or query terminal options (XTMODKEYS, keyboard flags), not colours. */
const PRIVATE_OPTION_FINALS: ReadonlySet<string> = new Set(["m", "u"]);
/** ESC sequences that answer (DECID, ESC Z) or reset the terminal (RIS, ESC c). ESC % (character set switching) goes too. */
const DROPPED_ESC: ReadonlySet<string> = new Set(["\x1bc", "\x1bZ"]);

function isOscSequence(seq: string): boolean {
  return seq.startsWith("\x1b]") || seq.startsWith("\x9d");
}

function isCsiSequence(seq: string): boolean {
  return seq.startsWith("\x1b[") || seq.startsWith("\x9b");
}

function isStringSequence(seq: string): boolean {
  return /^(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])/.test(seq);
}

/**
 * An OSC 8 hyperlink to https (or the empty link that ends one), and nothing
 * else: no control byte anywhere before its terminator.
 */
function isSafeLink(seq: string): boolean {
  const body = seq.replace(/^(?:\x1b\]|\x9d)/, "");
  const match = /^8;[^;\x00-\x1f\x7f-\x9f]*;([^\x00-\x1f\x7f-\x9f]*)(?:\x07|\x1b\\|\x9c)$/.exec(body);
  if (!match) return false;
  const uri = match[1] ?? "";
  return uri === "" || uri.toLowerCase().startsWith("https://");
}

/** A mode set/reset that only changes how the screen is drawn. */
function isDrawingModeChange(params: string): boolean {
  const isPrivate = params.startsWith("?");
  const modes = (isPrivate ? params.slice(1) : params).split(";");
  const allowed = isPrivate ? DRAWING_PRIVATE_MODES : DRAWING_ANSI_MODES;
  return modes.every((mode) => allowed.has(mode));
}

/**
 * `u`: plain `CSI u` restores the cursor (with `CSI s` saving it) and stays;
 * with a prefix (`> ? < =`) or parameters it is the keyboard protocol and goes.
 * `q`: `CSI <n> SP q` sets the cursor style and stays; with a prefix (`CSI > q`,
 * XTVERSION) it makes the terminal answer and goes.
 * `p`: `$ p` (DECRQM) answers and `" p` (DECSCL) changes the conformance
 * level, and any prefixed form is a query or pointer mode: they go. `! p`
 * (soft reset) stays.
 */
function keepFinalUqp(final: string, prefix: string, parameters: string, intermediates: string): boolean {
  if (final === "u") return prefix === "" && parameters === "" && intermediates === "";
  if (final === "q") return prefix === "";
  return prefix === "" && !/[$"]/.test(intermediates);
}

function keepCsi(seq: string): boolean {
  const final = seq.at(-1) ?? "";
  const params = seq.replace(/^(?:\x1b\[|\x9b)/, "").slice(0, -1);
  if (final === "h" || final === "l") return isDrawingModeChange(params);
  const prefix = /^[<=>?]/.exec(params)?.[0] ?? "";
  if (prefix !== "" && PRIVATE_OPTION_FINALS.has(final)) return false;
  if (final === "u" || final === "q" || final === "p") {
    const parameters = params.slice(prefix.length).replace(/[ -/]+$/, "");
    const intermediates = /[ -/]*$/.exec(params)?.[0] ?? "";
    return keepFinalUqp(final, prefix, parameters, intermediates);
  }
  return !REPORTING_CSI_FINALS.has(final);
}

function keepEsc(seq: string): boolean {
  return !DROPPED_ESC.has(seq) && !seq.startsWith("\x1b%");
}

function keepToken(token: EscapeToken): boolean {
  switch (token.kind) {
    case "text":
      return true;
    case "osc":
      return isSafeLink(token.value);
    case "csi":
      return keepCsi(token.value);
    case "esc":
      return keepEsc(token.value);
    default:
      return false;
  }
}

function joinKept(tokens: readonly EscapeToken[]): string {
  return tokens
    .filter(keepToken)
    .map((token) => token.value)
    .join("");
}

/** Complete output with the dangerous sequences removed (an unfinished one at the end is dropped). */
export function stripDangerousTerminalSequences(text: string): string {
  return joinKept(tokenizeTerminalText(text));
}

/** Filter the next chunk of one stream, given the carry from the chunk before. */
export function filterTerminalChunk(carry: string, chunk: string): FilteredChunk {
  const tokens = tokenizeTerminalText(carry + chunk);
  const last = tokens.at(-1);
  if (last?.kind !== "unfinished") return { output: joinKept(tokens), carry: "" };
  return {
    output: joinKept(tokens.slice(0, -1)),
    carry: last.value.length <= STREAM_CARRY_MAX ? last.value : "",
  };
}
