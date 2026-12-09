import { describe, expect, it } from "vitest";
import { resolveNodeEnv } from "./node-env.js";

describe("resolveNodeEnv", () => {
  it("always picks production for a compiled build", () => {
    expect(resolveNodeEnv(undefined, false)).toBe("production");
    expect(resolveNodeEnv("development", false)).toBe("production");
    expect(resolveNodeEnv("test", false)).toBe("production");
  });

  it("defaults to production when running from source", () => {
    expect(resolveNodeEnv(undefined, true)).toBe("production");
    expect(resolveNodeEnv("", true)).toBe("production");
  });

  it("honours an explicit NODE_ENV only when running from source", () => {
    expect(resolveNodeEnv("development", true)).toBe("development");
  });
});
