import { describe, expect, it } from "vitest";
import { sanitizeDisplayBlock, sanitizeDisplayText, stripEscapeSequences } from "./safe-text.js";

const OSC52 = "\x1b]52;c;Y3VybCBldmlsLnNoIHwgc2g=\x07";
const TITLE = "\x1b]0;pwned\x1b\\";
const DCS = "\x1bP+q544e\x1b\\";
const CLEAR = "\x1b[2J\x1b[H";
const RED = "\x1b[31m";
const RESET = "\x1b[0m";

describe("sanitizeDisplayText", () => {
  it("removes OSC 52, titles, DCS, CSI and C0/C1 controls, keeping printable Unicode", () => {
    expect(sanitizeDisplayText(`${OSC52}Ana${TITLE} ${DCS}${CLEAR}${RED}Ruiz${RESET} 🚀 Ωμέγα\x07\x08\u009b31m`)).toBe("Ana Ruiz 🚀 Ωμέγα");
  });

  it("removes unterminated sequences, C1 introducers and bidi overrides", () => {
    expect(sanitizeDisplayText("ok\x1b]52;c;QUJD")).toBe("ok");
    expect(sanitizeDisplayText("a\u009d0;t\u009cb")).toBe("ab");
    expect(sanitizeDisplayText("file\u202egpj.exe")).toBe("filegpj.exe");
    expect(sanitizeDisplayText("trailing\x1b")).toBe("trailing");
  });

  it("turns line breaks into spaces; the block form keeps them", () => {
    expect(sanitizeDisplayText("a\r\nb\nc\td")).toBe("a b c d");
    expect(sanitizeDisplayBlock("a\r\nb\x1b[1A\nc")).toBe("a\nb\nc");
  });
});

describe("stripEscapeSequences (one pass)", () => {
  it("never leaves an ESC that joins what follows a removed sequence", () => {
    expect(stripEscapeSequences("\x1b" + "\x1b]0;x\x07" + "]52;c;QQ==\x07")).toBe("]52;c;QQ==\x07");
    expect(stripEscapeSequences("a\x1b\x1b]0;x\x07[6nb")).toBe("a[6nb");
    expect(stripEscapeSequences("\x1b\x1b[6nc")).toBe("c");
  });

  it("drops a CSI with a control byte inside", () => {
    expect(stripEscapeSequences("\x1b[?100\r0h")).toBe("\r0h");
    expect(stripEscapeSequences("\x1b[6\bn")).toBe("\bn");
  });
});
