import { describe, expect, it } from "vitest";
import { appendOutputTail } from "./headless-run.js";

describe("appendOutputTail", () => {
  it("appends while the output fits", () => {
    expect(appendOutputTail("ab", "cd", 10)).toBe("abcd");
    expect(appendOutputTail("", "", 10)).toBe("");
  });

  it("keeps the newest half once the output grows past the limit", () => {
    expect(appendOutputTail("abcdefgh", "ijk", 10)).toBe("ghijk");
  });
});
