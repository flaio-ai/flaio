import { describe, expect, it } from "vitest";
import { paneLayout } from "./pane-layout.js";

describe("paneLayout", () => {
  it("puts the pane right of the sidebar on a wide screen", () => {
    expect(paneLayout(120, 40, true)).toEqual({ width: 94, rows: 36, left: 24, top: 3 });
    expect(paneLayout(120, 40, false)).toEqual({ width: 118, rows: 36, left: 0, top: 3 });
  });

  it("uses top tabs on a narrow screen and only reserves their rows when visible", () => {
    expect(paneLayout(80, 30, true)).toEqual({ width: 78, rows: 23, left: 0, top: 6 });
    expect(paneLayout(80, 30, false)).toEqual({ width: 78, rows: 26, left: 0, top: 3 });
  });
});
