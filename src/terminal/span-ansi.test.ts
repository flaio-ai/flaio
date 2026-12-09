import { describe, expect, it } from "vitest";
import { stripAnsi } from "../strip-ansi.js";
import type { Span } from "./screen-buffer.js";
import { spanLineToAnsi, truncateToWidth } from "./span-ansi.js";

function span(text: string, overrides: Partial<Span> = {}): Span {
  return {
    text,
    fg: undefined,
    bg: undefined,
    bold: false,
    italic: false,
    underline: false,
    dim: false,
    inverse: false,
    strikethrough: false,
    ...overrides,
  };
}

describe("truncateToWidth", () => {
  it("leaves text that fits untouched", () => {
    expect(truncateToWidth("hello", 5)).toBe("hello");
  });

  it("cuts text that is too wide", () => {
    expect(truncateToWidth("hello world", 5)).toBe("hello");
  });

  it("never splits a double-width character", () => {
    expect(truncateToWidth("a日本", 2)).toBe("a");
    expect(truncateToWidth("a日本", 3)).toBe("a日");
  });

  it("returns nothing for a non-positive width", () => {
    expect(truncateToWidth("hello", 0)).toBe("");
  });
});

describe("spanLineToAnsi", () => {
  it("joins the spans of a row in order", () => {
    const line = [span("foo ", { bold: true }), span("bar", { fg: "#ff0000" })];
    expect(stripAnsi(spanLineToAnsi(line, 80))).toBe("foo bar");
  });

  it("never renders more columns than the pane has", () => {
    const line = [span("12345"), span("67890", { inverse: true }), span("abcde")];
    expect(stripAnsi(spanLineToAnsi(line, 8))).toBe("12345678");
  });

  it("renders an empty row as an empty string", () => {
    expect(spanLineToAnsi([], 80)).toBe("");
  });
});
