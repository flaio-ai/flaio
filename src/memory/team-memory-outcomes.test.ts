import { describe, expect, it } from "vitest";
import {
  PROPOSE_ACTIVE_MESSAGE,
  PROPOSE_PENDING_MESSAGE,
  PROPOSE_UNKNOWN_MESSAGE,
  proposeOutcome,
  splitCitedIds,
} from "./team-memory-outcomes.js";

describe("proposeOutcome", () => {
  it("says the note is live or pending as the relay reported", () => {
    expect(proposeOutcome("p1", "active")).toEqual({ proposalId: "p1", status: "active", message: PROPOSE_ACTIVE_MESSAGE });
    expect(proposeOutcome("p1", "pending")).toEqual({ proposalId: "p1", status: "pending", message: PROPOSE_PENDING_MESSAGE });
  });

  it("is unknown when an older relay sends no status", () => {
    expect(proposeOutcome("p1", undefined)).toEqual({ proposalId: "p1", status: "unknown", message: PROPOSE_UNKNOWN_MESSAGE });
    expect(proposeOutcome("p1", null).status).toBe("unknown");
  });
});

describe("splitCitedIds", () => {
  it("records known ids and reports the rest, each once in first-seen order", () => {
    expect(splitCitedIds(["b", "x", "a", "b", "x"], new Set(["a", "b"]))).toEqual({ recorded: ["b", "a"], unknown: ["x"] });
  });

  it("handles no ids and no known notes", () => {
    expect(splitCitedIds([], new Set(["a"]))).toEqual({ recorded: [], unknown: [] });
    expect(splitCitedIds(["a"], new Set())).toEqual({ recorded: [], unknown: ["a"] });
  });
});
