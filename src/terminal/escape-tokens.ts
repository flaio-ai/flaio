// ---------------------------------------------------------------------------
// Terminal output split into tokens in ONE pass: plain text, complete escape
// sequences, broken ones and an unfinished one at the end. Filters decide per
// token and join what they keep. Text tokens never hold ESC or a C1 control,
// so nothing a filter drops can make the parts around it join into a new
// sequence (a stray ESC before a removed sequence, a control byte inside a CSI).
// Pure.
// ---------------------------------------------------------------------------

export type EscapeTokenKind =
  /** Printable text and C0 controls other than ESC (line breaks, tabs, backspace, BEL). */
  | "text"
  /** CSI with parameter, intermediate and final bytes only. */
  | "csi"
  /** OSC ended by BEL or ST. */
  | "osc"
  /** DCS, SOS, PM or APC ended by ST. */
  | "string"
  /** ESC, intermediate bytes, one final byte (RIS, charset selection, keypad modes). */
  | "esc"
  /** A sequence that cannot be completed: an ESC or CSI followed by a byte it does not allow, or a stray C1 control. */
  | "invalid"
  /** The start of a sequence cut off at the end of the text. */
  | "unfinished";

export interface EscapeToken {
  kind: EscapeTokenKind;
  value: string;
}

/**
 * Every character belongs to exactly one alternative, tried in this order.
 * The open forms (no final byte, no terminator) run to the first byte they
 * do not allow, or to the end of the text.
 */
const TOKEN = new RegExp(
  [
    "(?<csi>(?:\\x1b\\[|\\x9b)[0-?]*[ -/]*[@-~])",
    "(?<csiOpen>(?:\\x1b\\[|\\x9b)[0-?]*[ -/]*)",
    "(?<osc>(?:\\x1b\\]|\\x9d)[\\s\\S]*?(?:\\x07|\\x1b\\\\|\\x9c))",
    "(?<string>(?:\\x1b[PX^_]|[\\x90\\x98\\x9e\\x9f])[\\s\\S]*?(?:\\x1b\\\\|\\x9c))",
    "(?<stringOpen>(?:\\x1b[\\]PX^_]|[\\x9d\\x90\\x98\\x9e\\x9f])[\\s\\S]*)",
    "(?<esc>\\x1b[ -/]*[0-~])",
    "(?<escOpen>\\x1b[ -/]*)",
    "(?<c1>[\\x80-\\x9f])",
    "(?<text>[^\\x1b\\x80-\\x9f]+)",
  ].join("|"),
  "g",
);

type Groups = Partial<Record<"csi" | "csiOpen" | "osc" | "string" | "stringOpen" | "esc" | "escOpen" | "c1" | "text", string>>;

function kindOf(groups: Groups, atEnd: boolean): EscapeTokenKind {
  if (groups.text !== undefined) return "text";
  if (groups.csi !== undefined) return "csi";
  if (groups.osc !== undefined) return "osc";
  if (groups.string !== undefined) return "string";
  if (groups.esc !== undefined) return "esc";
  if (groups.stringOpen !== undefined) return "unfinished";
  if (groups.c1 !== undefined) return "invalid";
  return atEnd ? "unfinished" : "invalid";
}

/** `text` as tokens, in order; joined they give `text` back. */
export function tokenizeTerminalText(text: string): EscapeToken[] {
  return [...text.matchAll(TOKEN)].map((match) => ({
    kind: kindOf((match.groups ?? {}) as Groups, match.index + match[0].length === text.length),
    value: match[0],
  }));
}

/** `text` without any escape sequence, broken or unfinished one, or C1 control; other controls stay. */
export function textOnly(text: string): string {
  return tokenizeTerminalText(text)
    .filter((token) => token.kind === "text")
    .map((token) => token.value)
    .join("");
}
