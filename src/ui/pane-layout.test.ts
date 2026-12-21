import { describe, expect, it } from "vitest";
import { paneLayout, shellMainHeight } from "./pane-layout.js";

describe("paneLayout", () => {
  it("puts the pane right of the sidebar on a wide screen, below the attention band", () => {
    expect(paneLayout(120, 40, true)).toEqual({ width: 94, rows: 35, left: 24, top: 4 });
    expect(paneLayout(120, 40, false)).toEqual({ width: 118, rows: 35, left: 0, top: 4 });
  });

  it("uses top tabs on a narrow screen and only reserves their rows when visible", () => {
    expect(paneLayout(80, 30, true)).toEqual({ width: 78, rows: 22, left: 0, top: 7 });
    expect(paneLayout(80, 30, false)).toEqual({ width: 78, rows: 25, left: 0, top: 4 });
  });

  it("sizes the PTY from the same main height the shell draws", () => {
    const cases: ReadonlyArray<readonly [number, number, boolean]> = [
      [120, 40, true],
      [120, 40, false],
      [80, 30, true],
      [80, 30, false],
    ];
    cases.forEach(([columns, rows, sidebar]) => {
      expect(paneLayout(columns, rows, sidebar).rows).toBe(shellMainHeight(columns, rows, sidebar) - 3);
    });
  });
});
