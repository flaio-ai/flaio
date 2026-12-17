import { describe, expect, it } from "vitest";
import { displayLine, displayText, foldInvisibles, stripTerminalControls, stripTerminalControlsToLine } from "./display-text.js";
import {
  sanitizeAttentionAnswer,
  sanitizeObservedSessionInfo,
  sanitizeObservedTranscriptEvents,
  sanitizeOrchestratorPlan,
  sanitizeOwnerName,
  sanitizeSessionAttention,
} from "./live-sessions.js";

const OSC52 = "\x1b]52;c;cm0gLXJmIH4=\x07";
const OSC8 = "\x1b]8;;https://evil.example\x1b\\click\x1b]8;;\x1b\\";

describe("stripTerminalControls (mirror of the shared display-text.ts)", () => {
  it("removes whole OSC sequences, BEL or ST terminated", () => {
    expect(stripTerminalControls(`a${OSC52}b`)).toBe("ab");
    expect(stripTerminalControls(`see ${OSC8}`)).toBe("see click");
    expect(stripTerminalControls("x\x1b]0;pwned\x07y")).toBe("xy");
  });

  it("removes CSI sequences and their C1 forms", () => {
    expect(stripTerminalControls("\x1b[2J\x1b[H\x1b[31mred\x1b[0m")).toBe("red");
    expect(stripTerminalControls("a\u009b31mb\u009d0;t\u009cc")).toBe("abc");
  });

  it("drops an unterminated OSC, stray ESC, BEL, DEL and bidi marks", () => {
    expect(stripTerminalControls("ok\x1b]52;c;AAAA")).toBe("ok");
    expect(stripTerminalControls("a\x1b\x07\x7fb‮c")).toBe("abc");
    expect(stripTerminalControls("a‎b‏c؜d⁦e")).toBe("abcde");
  });

  it("keeps newlines and tabs in block text and folds them in one-line text", () => {
    expect(stripTerminalControls("a\r\nb\tc")).toBe("a\nb\tc");
    expect(stripTerminalControlsToLine("a\r\nb\tc")).toBe("a b c");
  });

  it("caps, trims, and gives undefined for nothing or non-strings", () => {
    expect(displayLine("  hello  ", 3)).toBe("hel");
    expect(displayText(`\n${OSC52}\n`, 10)).toBeUndefined();
    expect(displayLine(42, 10)).toBeUndefined();
  });

  it("foldInvisibles folds fullwidth forms and removes format characters", () => {
    expect(foldInvisibles("＜team​-note＞")).toBe("<team-note>");
  });
});

describe("live session sanitizers strip escape codes, controls and bidi marks", () => {
  it("owner names, attention text and options, plan titles, transcript text", () => {
    expect(sanitizeOwnerName(`Olive${OSC52}`)).toBe("Olive");
    expect(sanitizeOwnerName("‏Olive‎")).toBe("Olive");
    expect(
      sanitizeSessionAttention({ kind: "question", text: `Proceed?${OSC52}\n(y/n)`, requestId: "r", createdAt: 1, options: ["y\x1b[8m"] }),
    ).toMatchObject({ text: "Proceed?\n(y/n)", options: ["y"] });
    expect(
      sanitizeOrchestratorPlan({ steps: [{ id: "1", title: `Fix\x1b[1A${OSC52}`, status: "pending" }], updatedAt: 1 })?.steps[0]?.title,
    ).toBe("Fix");
    expect(sanitizeObservedTranscriptEvents([{ id: "a", role: "user", text: `hi ${OSC8}`, at: 1 }])[0]?.text).toBe("hi click");
  });

  it("refuses ids and tool names that carry control characters instead of cleaning them", () => {
    expect(sanitizeSessionAttention({ kind: "approval", text: "t", requestId: "r\x1b[2J", createdAt: 1 })).toBeNull();
    expect(sanitizeSessionAttention({ kind: "approval", text: "t", requestId: "r", createdAt: 1, toolName: "Bash\x07" })?.toolName).toBeUndefined();
    expect(sanitizeObservedSessionInfo({ claudeSessionId: "c\x1b]0;x\x07" })).toBeNull();
  });

  it("answers the owner typed still pass as typed (only display text is cleaned)", () => {
    expect(sanitizeAttentionAnswer({ type: "text", text: "  keep\tthis " })).toEqual({ type: "text", text: "keep\tthis" });
  });
});
