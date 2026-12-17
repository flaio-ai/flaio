import { describe, expect, it } from "vitest";
import { ago, composeLine, seg, segmentsWidth } from "./line.js";

const brackets = (text: string) => `[${text}]`;

describe("composeLine", () => {
  it("pads the left part and right-aligns the right part to the exact width", () => {
    expect(composeLine([seg("ab"), seg("cd")], 10, [seg("xy")])).toBe("abcd    xy");
  });

  it("applies each segment's style to its own text", () => {
    expect(composeLine([seg("ab", brackets)], 8, [seg("z", brackets)])).toBe("[ab]     [z]");
  });

  it("cuts the left part with an ellipsis and stops after the cut segment", () => {
    expect(composeLine([seg("abcdef"), seg("never")], 8, [seg("xy")])).toBe("abcd… xy");
  });

  it("stops adding segments once the left part is full", () => {
    expect(composeLine([seg("abcde"), seg("f")], 5)).toBe("abcde");
  });

  it("cuts without an ellipsis when only one column is left", () => {
    expect(composeLine([seg("abcd"), seg("efgh")], 5)).toBe("abcde");
  });

  it("drops the right part when it does not fit with a gap", () => {
    expect(composeLine([seg("ab")], 4, [seg("xyz")])).toBe("ab  ");
  });

  it("returns an empty string for a zero or negative width", () => {
    expect(composeLine([seg("ab")], 0, [seg("x")])).toBe("");
    expect(composeLine([seg("ab")], -3)).toBe("");
  });

  it("pads an empty line to the width", () => {
    expect(composeLine([], 3)).toBe("   ");
  });
});

describe("segmentsWidth", () => {
  it("sums visible widths and is zero for no segments", () => {
    expect(segmentsWidth([seg("ab"), seg("✓ ")])).toBe(4);
    expect(segmentsWidth([])).toBe(0);
  });
});

describe("ago", () => {
  it("reads recent times as now and older ones in minutes, hours and days", () => {
    expect(ago(0, 10_000)).toBe("now");
    expect(ago(0, 5 * 60_000)).toBe("5m");
    expect(ago(0, 3 * 3_600_000)).toBe("3h");
    expect(ago(0, 4 * 86_400_000)).toBe("4d");
  });

  it("treats a time in the future as now", () => {
    expect(ago(10_000, 0)).toBe("now");
  });
});
