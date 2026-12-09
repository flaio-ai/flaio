import { describe, expect, it } from "vitest";
import { gridToSpans } from "./screen-buffer.js";
import type { Cell } from "./xterm-bridge.js";

function cell(char: string, overrides: Partial<Cell> = {}): Cell {
  return {
    char,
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

function cells(text: string, overrides: Partial<Cell> = {}): Cell[] {
  return [...text].map((char) => cell(char, overrides));
}

describe("gridToSpans", () => {
  it("merges adjacent cells with the same style", () => {
    const [line] = gridToSpans([[...cells("ab"), ...cells("cd", { bold: true })]]);
    expect(line?.map((s) => s.text)).toEqual(["ab", "cd"]);
  });

  it("trims trailing blank cells", () => {
    const [line] = gridToSpans([cells("hi    ")]);
    expect(line?.map((s) => s.text)).toEqual(["hi"]);
  });

  it("drops a trailing span that is only blanks", () => {
    const [line] = gridToSpans([[...cells("hi", { bold: true }), ...cells("   ")]]);
    expect(line?.map((s) => s.text)).toEqual(["hi"]);
  });

  it("keeps a trailing inverse blank — an agent-drawn cursor in the last column", () => {
    const [line] = gridToSpans([[...cells("hi"), cell(" ", { inverse: true })]]);
    expect(line?.map((s) => [s.text, s.inverse])).toEqual([
      ["hi", false],
      [" ", true],
    ]);
  });

  it("keeps trailing underlined and struck-through blanks", () => {
    const [underlined] = gridToSpans([[...cells("a"), ...cells("  ", { underline: true })]]);
    expect(underlined?.at(-1)?.text).toBe("  ");
    const [struck] = gridToSpans([[...cells("a"), ...cells("  ", { strikethrough: true })]]);
    expect(struck?.at(-1)?.text).toBe("  ");
  });

  it("adds no text for the zero-width half of a double-width character", () => {
    const [line] = gridToSpans([[cell("日"), cell(""), cell("x")]]);
    expect(line?.map((s) => s.text)).toEqual(["日x"]);
  });
});
