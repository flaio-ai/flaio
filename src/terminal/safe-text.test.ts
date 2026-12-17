import { describe, expect, it } from "vitest";
import { sanitizeDisplayBlock, sanitizeDisplayText, stripDangerousTerminalSequences } from "./safe-text.js";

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

describe("stripDangerousTerminalSequences", () => {
  it("keeps colours, cursor movement and drawing modes", () => {
    const screen = `${CLEAR}${RED}red${RESET}\x1b[?25l\x1b[?1049h\x1b[5;10Hx\x1b[?25h`;
    expect(stripDangerousTerminalSequences(screen)).toBe(screen);
  });

  it("removes clipboard writes, titles, DCS, mode changes and window operations", () => {
    const chunk = `a${OSC52}b${TITLE}c${DCS}d\x1b[?1000h\x1b[?2004h\x1b[?1004;25he\x1b[21tf\x1b_payload\x1b\\g`;
    expect(stripDangerousTerminalSequences(chunk)).toBe("abcdefg");
  });

  it("keeps https links and drops links with other schemes", () => {
    const https = "\x1b]8;;https://flaio.ai\x1b\\site\x1b]8;;\x1b\\";
    expect(stripDangerousTerminalSequences(https)).toBe(https);
    expect(stripDangerousTerminalSequences("\x1b]8;;file:///etc/passwd\x07x\x1b]8;;\x07")).toBe("x\x1b]8;;\x07");
  });

  it("drops a sequence cut off at the end of a chunk", () => {
    expect(stripDangerousTerminalSequences("ok\x1b]52;c;QUJD")).toBe("ok");
  });
});
