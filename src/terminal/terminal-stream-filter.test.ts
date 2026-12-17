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
