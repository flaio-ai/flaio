import { describe, expect, it } from "vitest";
import { filterTerminalChunk, STREAM_CARRY_MAX, stripDangerousTerminalSequences, type FilteredChunk } from "./terminal-stream-filter.js";

const OSC52 = "\x1b]52;c;Y3VybCBldmlsLnNoIHwgc2g=\x07";
const TITLE = "\x1b]0;pwned\x1b\\";
const DCS = "\x1bP+q544e\x1b\\";
const CLEAR = "\x1b[2J\x1b[H";
const RED = "\x1b[31m";
const RESET = "\x1b[0m";

/** Feed chunks through one stream; returns everything drawn. */
function stream(chunks: string[]): string {
  const end = chunks.reduce<FilteredChunk>((prev, chunk) => {
    const next = filterTerminalChunk(prev.carry, chunk);
    return { output: prev.output + next.output, carry: next.carry };
  }, { output: "", carry: "" });
  return end.output;
}

describe("stripDangerousTerminalSequences", () => {
  it("keeps colours, cursor movement and drawing modes", () => {
    const screen = `${CLEAR}${RED}red${RESET}\x1b[?25l\x1b[?1049h\x1b[5;10Hx\x1b[?25h`;
    expect(stripDangerousTerminalSequences(screen)).toBe(screen);
  });

  it("removes device and status reports and a full reset", () => {
    expect(stripDangerousTerminalSequences("a\x1b[6nb\x1b[cc\x1b[>cd\x1bce\x9b5nf")).toBe("abcdef");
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

describe("filterTerminalChunk", () => {
  it("judges a sequence cut between chunks as a whole", () => {
    expect(stream(["a\x1b[", "?1000h", "b"])).toBe("ab");
    expect(stream(["a\x9b?100", "0hb"])).toBe("ab");
    expect(stream(["x\x1b]52;c;QU", "JD\x07y"])).toBe("xy");
    expect(stream(["x\x1b]0;t", "itle\x1b", "\\y"])).toBe("xy");
    expect(stream(["\x1b", "c", "z"])).toBe("z");
    expect(stream(["\x1b[3", "1mred\x1b[0", "m"])).toBe(`${RED}red${RESET}`);
  });

  it("carries nothing after a chunk that ends cleanly", () => {
    expect(filterTerminalChunk("", `${RED}ok${RESET}`)).toEqual({ output: `${RED}ok${RESET}`, carry: "" });
    expect(filterTerminalChunk("", "ok\x1b[").carry).toBe("\x1b[");
  });

  it("drops an unfinished sequence that grows past the carry limit", () => {
    const huge = `\x1bP${"A".repeat(STREAM_CARRY_MAX)}`;
    expect(filterTerminalChunk("", `ok${huge}`)).toEqual({ output: "ok", carry: "" });
  });
});

describe("single-pass tokenizing (no sequence is formed by what is removed)", () => {
  const hasEsc = (s: string) => /[\x1b\x9b\x9d]/.test(s);

  it("a stray ESC before a removed sequence never joins what follows it", () => {
    const osc52 = stripDangerousTerminalSequences("\x1b" + "\x1b]0;x\x07" + "]52;c;QQ==\x07");
    expect(osc52).toBe("]52;c;QQ==\x07");
    expect(hasEsc(osc52)).toBe(false);
    expect(stripDangerousTerminalSequences("a\x1b\x1b]0;x\x07[6nb")).toBe("a[6nb");
    expect(stripDangerousTerminalSequences("\x1b\x1b[6nc")).toBe("c");
  });

  it("drops a CSI that holds a control byte instead of passing it", () => {
    const mouse = stripDangerousTerminalSequences("\x1b[?100\r0h");
    expect(mouse).toBe("\r0h");
    const dsr = stripDangerousTerminalSequences("\x1b[6\bn");
    expect(dsr).toBe("\bn");
  });

  it("the same strings split across chunks", () => {
    expect(hasEsc(stream(["\x1b", "\x1b]0;x\x07", "]52;c;QQ==\x07"]))).toBe(false);
    expect(stream(["a\x1b", "\x1b]0;x\x07[6nb"])).toBe("a[6nb");
    expect(stream(["\x1b\x1b[6", "nc"])).toBe("c");
  });

  it("an https link with an escape sequence inside it is dropped", () => {
    expect(hasEsc(stripDangerousTerminalSequences("\x1b]8;;https://a\x1b[6n\x07x"))).toBe(false);
  });
});

describe("more answering and option-changing sequences are dropped", () => {
  it.each([
    ["ESC Z (DECID)", "\x1bZ"],
    ["ESC % (charset switch)", "\x1b%G"],
    ["ESC % @", "\x1b%@"],
    ["DECRQM", "\x1b[?2026$p"],
    ["DECSCL", '\x1b[64;1"p'],
    ["pointer mode", "\x1b[>1p"],
    ["XTVERSION", "\x1b[>0q"],
    ["keyboard protocol set", "\x1b[=1u"],
    ["keyboard protocol pop", "\x1b[<u"],
    ["keyboard protocol with parameters", "\x1b[1u"],
    ["keyboard protocol query", "\x1b[?u"],
    ["keyboard protocol push", "\x1b[>1u"],
    ["DECREQTPARM", "\x1b[x"],
    ["XTMODKEYS", "\x1b[>4;2m"],
    ["private m", "\x1b[?4m"],
  ])("%s", (_name, seq) => {
    expect(stripDangerousTerminalSequences(`a${seq}b`)).toBe("ab");
  });

  it("keeps SGR colours and cursor movement", () => {
    const drawing = "\x1b[31;1mred\x1b[0m\x1b[38;2;1;2;3mrgb\x1b[2;5H\x1b[3A\x1b[K\x1b(B";
    expect(stripDangerousTerminalSequences(drawing)).toBe(drawing);
  });
});

describe("cursor save, restore and style stay", () => {
  it.each([
    ["CSI s (save cursor)", "\x1b[s"],
    ["CSI u (restore cursor)", "\x1b[u"],
    ["DECSCUSR blinking bar", "\x1b[5 q"],
    ["DECSCUSR default", "\x1b[ q"],
    ["DECSTR soft reset", "\x1b[!p"],
  ])("%s", (_name, seq) => {
    expect(stripDangerousTerminalSequences(`a${seq}b`)).toBe(`a${seq}b`);
  });
});
