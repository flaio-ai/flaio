import { describe, expect, it } from "vitest";
import type { TeamMemoryItem } from "../contracts/supervisor.js";
import { createContextTracker } from "./context-tracker.js";
import { SessionNoteUses } from "./note-uses.js";
import { MemoryUsageReporter } from "./usage-reporter.js";

const item = (id: string): TeamMemoryItem => ({ id, title: id, body: "b", scope: "repo", updatedAt: 1 });

function setup() {
  const usage = new MemoryUsageReporter({ send: () => false, now: () => 5, setTimer: () => null, clearTimer: () => {} });
  const tracker = createContextTracker(() => 5);
  return { usage, tracker, uses: new SessionNoteUses(usage, tracker) };
}

describe("SessionNoteUses", () => {
  it("records search hits, which then count as known for a citation", () => {
    const { usage, tracker, uses } = setup();
    const entries = [item("a"), item("b")];
    expect(uses.recordHits("s1", entries)).toBe(entries);
    expect(usage.pendingCount("s1")).toBe(2);
    expect(uses.cite("s1", ["d"], ["a", "d", "x"], "shaped it")).toEqual({ recorded: ["a", "d"], unknown: ["x"] });
    expect(tracker.getState().sessions.s1?.used.a?.how).toBe("cited");
  });

  it("records nothing without a session or hits, and forgets found ids when the session closes", () => {
    const { usage, uses } = setup();
    expect(uses.recordHits(null, [item("a")])).toHaveLength(1);
    expect(uses.recordHits("s1", [])).toEqual([]);
    expect(usage.pendingCount()).toBe(0);
    uses.recordHits("s1", [item("a")]);
    uses.sessionClosed("s1");
    expect(uses.cite("s1", [], ["a"], "why")).toEqual({ recorded: [], unknown: ["a"] });
    uses.recordHits("s2", [item("b")]);
    uses.forgetAll();
    expect(usage.pendingCount()).toBe(0);
    expect(uses.cite("s2", [], ["b"], "why").unknown).toEqual(["b"]);
  });
});
