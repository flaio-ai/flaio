import { describe, expect, it } from "vitest";
import { RelayToCliMsgSchema } from "./relay-message-schemas.js";

const entry = { id: "n1", title: "Deploys", body: "Use the workflow.", scope: "repo", updatedAt: 1 };

function parseTeamMemory(extra: Record<string, unknown>, item: Record<string, unknown> = entry) {
  const parsed = RelayToCliMsgSchema.safeParse({
    type: "relay_team_memory",
    sessionId: "s1",
    orgId: "o",
    repoFullName: "acme/api",
    entries: [item],
    ...extra,
  });
  if (!parsed.success || parsed.data.type !== "relay_team_memory") throw new Error("not parsed");
  return parsed.data;
}

describe("relay_team_memory schema", () => {
  it("keeps the relay's prompt and the attribution fields", () => {
    const msg = parseTeamMemory(
      { prompt: '<team-note author="Ana">x</team-note>' },
      { ...entry, authorUid: "u1", authorName: "Ana", editedByUid: "u2", editedByName: "Sam", editedByOthers: true },
    );
    expect(msg.prompt).toBe('<team-note author="Ana">x</team-note>');
    expect(msg.entries[0]).toMatchObject({ authorUid: "u1", authorName: "Ana", editedByUid: "u2", editedByName: "Sam", editedByOthers: true });
  });

  it("still parses an older relay's message, without prompt or authors", () => {
    const msg = parseTeamMemory({});
    expect(msg.prompt).toBeUndefined();
    expect(msg.entries[0]?.authorName).toBeUndefined();
  });

  it("cleans names and drops malformed optional fields instead of the whole message", () => {
    const msg = parseTeamMemory({ prompt: 42 }, { ...entry, authorName: "Eve\x1b]0;x\x07‮", editedByName: 7, editedByOthers: "yes" });
    expect(msg.prompt).toBeUndefined();
    expect(msg.entries[0]?.authorName).toBe("Eve");
    expect(msg.entries[0]?.editedByName).toBeUndefined();
    expect(msg.entries[0]?.editedByOthers).toBeUndefined();
  });
});
