// ---------------------------------------------------------------------------
// Text from teammates and the relay, made safe for this user's terminal.
//
// Display text (session and owner names, attention text, plan steps, notes,
// transcript excerpts) loses every escape sequence (CSI, OSC including OSC 52
// clipboard writes, DCS, APC, PM, SOS) and every C0/C1 control character, plus
// bidi overrides that could reorder what is shown. Printable Unicode stays;
// line breaks stay only in block text.
//
// A teammate's live terminal stream is filtered differently: see
// terminal-stream-filter.ts.
// ---------------------------------------------------------------------------

export const ESCAPE_SEQUENCE =
  /\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b\][\s\S]*?(?:\x07|\x1b\\|\x9c|$)|\x9d[\s\S]*?(?:\x07|\x9c|$)|\x1b[PX^_][\s\S]*?(?:\x1b\\|\x9c|$)|[\x90\x98\x9e\x9f][\s\S]*?(?:\x9c|$)|\x1b[ -/]*(?![[\]PX^_])[0-~]|\x1b$/g;
const CONTROL_EXCEPT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g;
const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** `text` without escape sequences (CSI, OSC, DCS, APC, PM, SOS, two-byte ESC), control characters left as they are. */
export function stripEscapeSequences(text: string): string {
  return text.replace(ESCAPE_SEQUENCE, "");
}

/** Multi-line display text: no escape sequences or control characters; line breaks kept. */
export function sanitizeDisplayBlock(text: string): string {
  return stripEscapeSequences(text.replace(/\r\n?/g, "\n"))
    .replace(/\t/g, " ")
    .replace(CONTROL_EXCEPT_NEWLINE, "")
    .replace(BIDI_CONTROLS, "");
}

/** One-line display text: as sanitizeDisplayBlock, with line breaks turned into spaces. */
export function sanitizeDisplayText(text: string): string {
  return sanitizeDisplayBlock(text).replace(/\n/g, " ");
}
