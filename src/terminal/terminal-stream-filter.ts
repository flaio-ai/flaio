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
// ---------------------------------------------------------------------------

import { ESCAPE_SEQUENCE } from "./safe-text.js";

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
/** CSI finals that make the terminal answer (DSR, DA) or act on the window. */
const REPORTING_CSI_FINALS: ReadonlySet<string> = new Set(["n", "c", "t"]);

/** Every sequence, complete or cut off at the end of the text. */
const SEQUENCE_OR_UNFINISHED = new RegExp(`${ESCAPE_SEQUENCE.source}|\x1b\\[[0-?]*[ -/]*$|\x9b[0-?]*[ -/]*$|\x1b[ -/]+$`, "g");
const COMPLETE_SEQUENCE_AT_START =
  /^(?:\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b\][\s\S]*?(?:\x07|\x1b\\|\x9c)|\x9d[\s\S]*?(?:\x07|\x9c)|\x1b[PX^_][\s\S]*?(?:\x1b\\|\x9c)|[\x90\x98\x9e\x9f][\s\S]*?\x9c|\x1b[ -/]*(?![[\]PX^_])[0-~])/;

function isOscSequence(seq: string): boolean {
  return seq.startsWith("\x1b]") || seq.startsWith("\x9d");
}

function isCsiSequence(seq: string): boolean {
  return seq.startsWith("\x1b[") || seq.startsWith("\x9b");
}

function isStringSequence(seq: string): boolean {
  return /^(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])/.test(seq);
}

/** An OSC 8 hyperlink to https (or the empty link that ends one). */
function isSafeLink(seq: string): boolean {
  const body = seq.replace(/^(?:\x1b\]|\x9d)/, "");
  const match = /^8;[^;]*;([^\x07\x1b\x9c]*)/.exec(body);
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

function keepCsi(seq: string): boolean {
  const final = seq.at(-1) ?? "";
  const params = seq.replace(/^(?:\x1b\[|\x9b)/, "").slice(0, -1);
  if (final === "h" || final === "l") return isDrawingModeChange(params);
  return !REPORTING_CSI_FINALS.has(final);
}

function keepTerminalSequence(seq: string): boolean {
  if (isOscSequence(seq)) return isSafeLink(seq);
  if (isStringSequence(seq)) return false;
  if (isCsiSequence(seq)) return keepCsi(seq);
  return seq !== "\x1b" && seq !== "\x1bc";
}

/** Complete output with the dangerous sequences removed (an unfinished one at the end is dropped). */
export function stripDangerousTerminalSequences(text: string): string {
  return text.replace(ESCAPE_SEQUENCE, (seq) => (keepTerminalSequence(seq) ? seq : ""));
}

/** Where the unfinished sequence at the end of `text` starts, or -1 when it ends cleanly. */
export function incompleteTailStart(text: string): number {
  const last = [...text.matchAll(SEQUENCE_OR_UNFINISHED)].at(-1);
  if (!last || last.index + last[0].length !== text.length) return -1;
  return COMPLETE_SEQUENCE_AT_START.test(last[0]) ? -1 : last.index;
}

/** Filter the next chunk of one stream, given the carry from the chunk before. */
export function filterTerminalChunk(carry: string, chunk: string): FilteredChunk {
  const text = carry + chunk;
  const tail = incompleteTailStart(text);
  if (tail < 0) return { output: stripDangerousTerminalSequences(text), carry: "" };
  const pending = text.slice(tail);
  return {
    output: stripDangerousTerminalSequences(text.slice(0, tail)),
    carry: pending.length <= STREAM_CARRY_MAX ? pending : "",
  };
}
