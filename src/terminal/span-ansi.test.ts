import chalk from "chalk";
import { beforeAll, describe, expect, it } from "vitest";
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

describe("spanLineToAnsi cursor", () => {
  // The cursor is styling only, so the tests need chalk to emit colors
  beforeAll(() => {
    chalk.level = 3;
  });

  /** The cursor block: black text on a white background. */
  const block = (text: string): string => chalk.bgWhite(chalk.black(text));

  it("leaves a row without a cursor untouched", () => {
    const line = [span("hello")];
    expect(spanLineToAnsi(line, 80, undefined)).toBe(spanLineToAnsi(line, 80));
    expect(spanLineToAnsi(line, 80)).toBe("hello");
  });

  it("draws the cursor as a block over the cell it is on", () => {
    expect(spanLineToAnsi([span("hello")], 80, 1)).toBe(`h${block("e")}llo`);
  });

  it("finds the cursor cell across spans, keeping each span's own style", () => {
    const line = [span("ab", { bold: true }), span("cd", { fg: "#ff0000" })];
    const out = spanLineToAnsi(line, 80, 3);
    expect(out).toBe(chalk.bold("ab") + chalk.hex("#ff0000")("c") + block("d"));
    expect(stripAnsi(out)).toBe("abcd");
  });

  it("replaces the cell's own colors and dimming so the block is always visible", () => {
    const line = [span("x", { fg: "#333333", dim: true })];
    expect(spanLineToAnsi(line, 80, 0)).toBe(block("x"));
  });

  it("drops the inverse of an already-inverse cell so the cursor still stands out", () => {
    const line = [span("abc", { inverse: true })];
    const inv = (text: string): string => chalk.bgWhite(chalk.black(text));
    expect(spanLineToAnsi(line, 80, 1)).toBe(`${inv("a")}b${inv("c")}`);
  });

  it("draws the cursor past the trimmed end of the row", () => {
    expect(spanLineToAnsi([span("hi")], 80, 5)).toBe(`hi   ${block(" ")}`);
  });

  it("draws the cursor on an empty row", () => {
    expect(spanLineToAnsi([], 80, 0)).toBe(block(" "));
    expect(spanLineToAnsi([span("")], 80, 2)).toBe(`  ${block(" ")}`);
  });

  it("keeps the cursor inside the pane", () => {
    // xterm reports x === cols while a wrap is pending
    expect(spanLineToAnsi([span("abcde")], 5, 5)).toBe(`abcd${block("e")}`);
    const out = spanLineToAnsi([span("ab")], 5, 9);
    expect(out).toBe(`ab  ${block(" ")}`);
    expect(stripAnsi(out)).toHaveLength(5);
  });

  it("covers a double-width character from either of its columns", () => {
    const line = [span("a日本b")];
    const expected = `a${block("日")}本b`;
    expect(spanLineToAnsi(line, 80, 1)).toBe(expected);
    expect(spanLineToAnsi(line, 80, 2)).toBe(expected);
    expect(spanLineToAnsi(line, 80, 3)).toBe(`a日${block("本")}b`);
  });

  it("keeps combining marks with the character under the cursor", () => {
    const line = [span("ae\u0301z")];
    expect(spanLineToAnsi(line, 80, 1)).toBe(`a${block("e\u0301")}z`);
  });

  it("ignores a negative cursor column", () => {
    expect(spanLineToAnsi([span("hi")], 80, -1)).toBe("hi");
  });
});

describe("spanLineToAnsi selection", () => {
  beforeAll(() => {
    chalk.level = 3;
  });

  const selected = (text: string): string => chalk.bgHex("#2f5d9b")(chalk.hex("#ffffff")(text));
  const block = (text: string): string => chalk.bgWhite(chalk.black(text));

  it("draws the selected columns, end exclusive", () => {
    expect(spanLineToAnsi([span("hello")], 80, undefined, [1, 4])).toBe(`h${selected("ell")}o`);
  });

  it("runs across spans and replaces their colors", () => {
    const line = [span("ab", { fg: "#ff0000" }), span("cd", { dim: true })];
    const out = spanLineToAnsi(line, 80, undefined, [1, 3]);
    expect(out).toBe(chalk.hex("#ff0000")("a") + selected("b") + selected("c") + chalk.dim("d"));
    expect(stripAnsi(out)).toBe("abcd");
  });

  it("covers the blank part of a row", () => {
    expect(spanLineToAnsi([span("hi")], 10, undefined, [0, 10])).toBe(selected("hi") + selected("        "));
    expect(spanLineToAnsi([], 4, undefined, [1, 3])).toBe(` ${selected("  ")}`);
  });

  it("never draws past the pane", () => {
    expect(stripAnsi(spanLineToAnsi([span("hi")], 5, undefined, [0, 500]))).toBe("hi   ");
  });

  it("keeps the cursor visible inside a selection", () => {
    expect(spanLineToAnsi([span("hello")], 80, 2, [0, 5])).toBe(
      selected("he") + block("l") + selected("lo"),
    );
  });

  it("selects a double-width character by its first column", () => {
    expect(stripAnsi(spanLineToAnsi([span("世界ab")], 80, undefined, [0, 2]))).toBe("世界ab");
    expect(spanLineToAnsi([span("世界ab")], 80, undefined, [0, 2])).toBe(`${selected("世")}界ab`);
  });

  it("ignores an empty range", () => {
    expect(spanLineToAnsi([span("hello")], 80, undefined, [3, 3])).toBe("hello");
  });
});
