// MIRROR of flaio-app packages/shared/src/display-text.ts — keep the two in sync.
// ---------------------------------------------------------------------------
// Display text from untrusted senders (a teammate's CLI, a browser, an agent).
// Such text reaches terminals (the CLI's Team and Watch views) and agents'
// prompts, so it must never carry terminal escape sequences: an OSC 52 write
// poisons the clipboard, cursor moves draw fake prompts, a title change spoofs
// the window. These helpers remove whole escape sequences first, then every
// remaining control character. Pure; used by the shared sanitizers, so the
// relay, the functions and the web app all get the same result.
// ---------------------------------------------------------------------------

/**
 * Escape sequences, matched whole so no payload is left behind:
 *  - OSC, DCS, SOS, PM, APC strings (ESC ] / P / X / ^ / _, or their C1 forms),
 *    up to BEL or ST (ESC \ or U+009C), or to the end when unterminated;
 *  - CSI (ESC [ or U+009B) with its parameter and intermediate bytes and final byte;
 *  - any other two-character ESC sequence.
 */
const ESCAPE_SEQUENCE =
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  /(?:\u001b[\]PX^_]|[\u0090\u0098\u009d\u009e\u009f])[\s\S]*?(?:\u0007|\u001b\\|\u009c|$)|(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]?|\u001b[\s\S]?/g;

/** C0 controls except tab and newline, DEL, and C1 controls. */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_EXCEPT_TAB_NEWLINE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** Every C0 control, DEL and C1 control. */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const ANY_CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * Bidirectional marks, embeddings, overrides and isolates (LRM, RLM, ALM
 * included): they reorder what a reader sees (a "Trojan Source" style spoof)
 * without being control characters.
 */
const BIDI_CONTROL = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Every invisible format character (zero-width spaces and joiners, bidi marks, soft hyphen, BOM, tags). */
const FORMAT_CHARACTERS = /\p{Cf}/gu;

/**
 * Text as a parser of prefixes and tags should see it: compatibility forms
 * folded (fullwidth `＜` and `！` become `<` and `!`), and every invisible
 * format character removed, so nothing hidden can sit in front of a command
 * prefix or inside a tag. For matching and for text that is never shown as
 * typed by its author; display text keeps joiners (emoji sequences).
 */
export function foldInvisibles(text: string): string {
  return text.normalize("NFKC").replace(FORMAT_CHARACTERS, "");
}

function withoutEscapes(text: string): string {
  return text.replace(ESCAPE_SEQUENCE, "").replace(BIDI_CONTROL, "");
}

/**
 * Multi-line display text (a question, a transcript message, a note body):
 * escape sequences and control characters removed; newlines and tabs kept,
 * a carriage return before a newline dropped.
 */
export function stripTerminalControls(text: string): string {
  return withoutEscapes(text.replace(/\r\n/g, "\n")).replace(CONTROL_EXCEPT_TAB_NEWLINE, "");
}

/** One-line display text (a name, a title, a status): as stripTerminalControls, and line breaks and tabs become spaces. */
export function stripTerminalControlsToLine(text: string): string {
  return withoutEscapes(text).replace(/[\r\n\t]+/g, " ").replace(ANY_CONTROL, "");
}

/** A trimmed, control-free one-line string cut to `max` characters; undefined when not a string or nothing is left. */
export function displayLine(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = stripTerminalControlsToLine(value).trim();
  return clean.length === 0 ? undefined : clean.slice(0, max);
}

/** A trimmed, control-free multi-line string cut to `max` characters; undefined when not a string or nothing is left. */
export function displayText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = stripTerminalControls(value).trim();
  return clean.length === 0 ? undefined : clean.slice(0, max);
}
