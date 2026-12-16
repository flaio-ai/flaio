import { describe, expect, it } from "vitest";
import { extractMarkedBlock } from "./note-format.js";

describe("extractMarkedBlock", () => {
  it("returns the lines between the last begin marker and the first end marker after it", () => {
    const text = "BEGIN echo\nold\nEND\nnoise\nBEGIN first\nsecond\nlast END tail";
    expect(extractMarkedBlock(text, "BEGIN", "END")).toEqual({ ok: true, lines: [" first", "second", "last "] });
  });

  it("reads a block on one line only when the end marker follows the begin marker", () => {
    expect(extractMarkedBlock("BEGIN body END", "BEGIN", "END")).toEqual({ ok: true, lines: [" body "] });
    expect(extractMarkedBlock("END BEGIN body", "BEGIN", "END")).toEqual({ ok: false, reason: "incomplete" });
  });

  it("reports missing markers, including for empty text", () => {
    expect(extractMarkedBlock("", "BEGIN", "END")).toEqual({ ok: false, reason: "no_markers" });
    expect(extractMarkedBlock("just text END", "BEGIN", "END")).toEqual({ ok: false, reason: "no_markers" });
  });
});
