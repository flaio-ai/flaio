import { describe, expect, it } from "vitest";
import { describeEntry } from "./activity-log.js";

describe("describeEntry", () => {
  it("shortens per-process session ids to #N", () => {
    const line = describeEntry({ at: 1, type: "tool", action: "send_to_session", outcome: "ok", detail: "to session-12-a1b2c3 and session-3-0f9e8d" });
    expect(line).toContain("to #12 and #3");
  });

  it("still shortens the older session-N form", () => {
    expect(describeEntry({ at: 1, type: "tool", action: "send_to_session", outcome: "ok", detail: "to session-4" })).toContain("to #4");
  });
});
