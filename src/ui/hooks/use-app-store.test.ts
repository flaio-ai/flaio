import { describe, expect, it } from "vitest";
import type { SessionState } from "../../store/app-store.js";
import { sessionDisplayName } from "./use-app-store.js";

const session = (id: string, displayName: string): SessionState => ({ id, driverName: "claude", displayName, cwd: "/w", status: "running" });

describe("sessionDisplayName", () => {
  it("names the listed session", () => {
    expect(sessionDisplayName([session("a", "Claude Code"), session("b", "Gemini")], "b")).toBe("Gemini");
  });

  it("is empty for no session or one that is not listed", () => {
    expect(sessionDisplayName([session("a", "Claude Code")], null)).toBe("");
    expect(sessionDisplayName([], "a")).toBe("");
  });
});
