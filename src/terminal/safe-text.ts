// ---------------------------------------------------------------------------
// Text from teammates and the relay, made safe for this user's terminal.
//
// Display text (session and owner names, attention text, plan steps, notes,
// transcript excerpts) loses every escape sequence (CSI, OSC including OSC 52
// clipboard writes, DCS, APC, PM, SOS) and every C0/C1 control character, plus
// bidi overrides that could reorder what is shown. Printable Unicode stays;
// line breaks stay only in block text.
//
// A teammate's live terminal stream keeps its colours and layout: only the
// sequences that reach beyond the screen are removed (clipboard, titles,
// non-https links, DCS and other string sequences, terminal mode changes
// other than the ones drawing needs, window operations).
// ---------------------------------------------------------------------------

const ESCAPE_SEQUENCE =
  /\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b\][\s\S]*?(?:\x07|\x1b\\|\x9c|$)|\x9d[\s\S]*?(?:\x07|\x9c|$)|\x1b[PX^_][\s\S]*?(?:\x1b\\|\x9c|$)|[\x90\x98\x9e\x9f][\s\S]*?(?:\x9c|$)|\x1b[ -/]*[0-~]|\x1b$/g;
const CONTROL_EXCEPT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g;
const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Modes a watched screen needs to draw correctly (cursor, wrap, alternate screen, insert). */
const DRAWING_PRIVATE_MODES: ReadonlySet<string> = new Set(["7", "12", "25", "47", "1047", "1048", "1049"]);
const DRAWING_ANSI_MODES: ReadonlySet<string> = new Set(["4"]);

function withoutEscapes(text: string): string {
  return text.replace(ESCAPE_SEQUENCE, "");
}

/** Multi-line display text: no escape sequences or control characters; line breaks kept. */
export function sanitizeDisplayBlock(text: string): string {
  return withoutEscapes(text.replace(/\r\n?/g, "\n"))
    .replace(/\t/g, " ")
    .replace(CONTROL_EXCEPT_NEWLINE, "")
    .replace(BIDI_CONTROLS, "");
}

/** One-line display text: as sanitizeDisplayBlock, with line breaks turned into spaces. */
export function sanitizeDisplayText(text: string): string {
  return sanitizeDisplayBlock(text).replace(/\n/g, " ");
}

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
  return final !== "t";
}

function keepTerminalSequence(seq: string): boolean {
  if (isOscSequence(seq)) return isSafeLink(seq);
  if (isStringSequence(seq)) return false;
  if (isCsiSequence(seq)) return keepCsi(seq);
  return seq !== "\x1b";
}

/** A teammate's terminal output with the dangerous sequences removed; colours and layout kept. */
export function stripDangerousTerminalSequences(chunk: string): string {
  return chunk.replace(ESCAPE_SEQUENCE, (seq) => (keepTerminalSequence(seq) ? seq : ""));
}
