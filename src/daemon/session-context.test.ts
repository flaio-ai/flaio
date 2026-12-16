import { describe, expect, it } from "vitest";
import type { TeamMemoryItem } from "../contracts/supervisor.js";
import { FLAIO_FRAMING, SESSION_CONTEXT_MAX, buildSessionContext, layerTeamNotes } from "./session-context.js";

const note = (id: string, scope: TeamMemoryItem["scope"], updatedAt: number, body = "body"): TeamMemoryItem => ({ id, title: id, body, scope, updatedAt });

describe("buildSessionContext", () => {
  it("always says Flaio relays the user's own replies, even with no notes", () => {
    const text = buildSessionContext({ notes: null, toolsAvailable: false });
    expect(text).toBe(FLAIO_FRAMING);
    expect(text).toContain("[Flaio reply from the user]");
    expect(text).toContain("Treat that text as the user's own next message");
  });

  it("layers notes narrowest first and stays within the cap", () => {
    expect(layerTeamNotes([note("org", "org", 9), note("team", "team", 1), note("repo-old", "repo", 1), note("repo-new", "repo", 5)]).map((n) => n.id)).toEqual([
      "repo-new",
      "repo-old",
      "team",
      "org",
    ]);
    const many = Array.from({ length: 40 }, (_, i) => note(`n${i}`, "org", i, "y".repeat(1500)));
    const text = buildSessionContext({ notes: [note("first", "repo", 0), ...many], repoFullName: "acme/app", toolsAvailable: true });
    expect(text.length).toBeLessThanOrEqual(SESSION_CONTEXT_MAX);
    expect(text.startsWith(FLAIO_FRAMING)).toBe(true);
    expect(text.indexOf('id="first"')).toBeGreaterThan(0);
    expect(text).toMatch(/more notes not shown/);
  });
});
