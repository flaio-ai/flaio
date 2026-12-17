import { describe, expect, it } from "vitest";
import { mapWith, mapWithout } from "./readonly-map.js";

describe("readonly map helpers", () => {
  it("sets a key on a copy, leaving the original alone", () => {
    const original = new Map([["a", 1]]);
    const next = mapWith(original, "b", 2);
    expect([...next]).toEqual([["a", 1], ["b", 2]]);
    expect([...original]).toEqual([["a", 1]]);
  });

  it("replaces an existing key in place of order", () => {
    expect([...mapWith(new Map([["a", 1], ["b", 2]]), "a", 3)]).toEqual([["a", 3], ["b", 2]]);
  });

  it("removes a key on a copy, and ignores a missing key", () => {
    const original = new Map([["a", 1], ["b", 2]]);
    expect([...mapWithout(original, "a")]).toEqual([["b", 2]]);
    expect([...mapWithout(original, "zzz")]).toEqual([["a", 1], ["b", 2]]);
    expect(original.size).toBe(2);
    expect(mapWithout(new Map<string, number>(), "a").size).toBe(0);
  });
});
