import { describe, expect, it } from "vitest";
import { RelayToCliMsgSchema, TeamMemoryItemSchema } from "../relay/relay-message-schemas.js";
import { LIVE_SESSION_LIMITS } from "./live-sessions.js";
import { SESSION_KINDS, defaultAgentLabel, isSessionKind } from "./session-lineage.js";
import {
  isActiveTeamMemoryStatus,
  mergeSessionContextUses,
  normalizeTeamMemoryStatus,
  SESSION_CONTEXT_LIMITS,
  sanitizeSessionContextUses,
} from "./supervisor.js";

const answer = (a: unknown) => ({
  type: "relay_answer_attention",
  sessionId: "s1",
  requestId: "r1",
  answer: a,
  answeredBy: { uid: "u2", name: "Ana" },
});

describe("round 3 CLI contract mirror", () => {
  it("accepts every relay_answer_attention answer shape", () => {
    for (const a of [{ type: "allow" }, { type: "deny" }, { type: "deny", reason: "no" }, { type: "option", option: "Yes" }, { type: "text", text: "use sqlite" }]) {
      expect(RelayToCliMsgSchema.safeParse(answer(a)).success).toBe(true);
    }
  });

  it("rejects malformed or oversized answers", () => {
    expect(RelayToCliMsgSchema.safeParse(answer({ type: "maybe" })).success).toBe(false);
    expect(RelayToCliMsgSchema.safeParse(answer({ type: "text", text: "" })).success).toBe(false);
    expect(RelayToCliMsgSchema.safeParse(answer({ type: "text", text: "x".repeat(LIVE_SESSION_LIMITS.text + 1) })).success).toBe(false);
    expect(RelayToCliMsgSchema.safeParse({ ...answer({ type: "allow" }), answeredBy: undefined }).success).toBe(false);
  });

  it("knows the observed session kind", () => {
    expect(SESSION_KINDS).toContain("observed");
    expect(isSessionKind("observed")).toBe(true);
    expect(defaultAgentLabel("Claude Code", "observed")).toBe("Claude Code · observed");
  });

  it("reads legacy approved team memory as active", () => {
    expect(normalizeTeamMemoryStatus("approved")).toBe("active");
    expect(isActiveTeamMemoryStatus("active")).toBe(true);
    expect(isActiveTeamMemoryStatus("pending")).toBe(false);
    expect(normalizeTeamMemoryStatus("bogus")).toBeNull();
  });

  it("accepts an optional knowledge kind on team memory items", () => {
    const item = { id: "m1", title: "t", body: "b", scope: "org", updatedAt: 1 };
    expect(TeamMemoryItemSchema.safeParse({ ...item, kind: "gotcha" }).success).toBe(true);
    expect(TeamMemoryItemSchema.safeParse(item).success).toBe(true);
    expect(TeamMemoryItemSchema.safeParse({ ...item, kind: "rumour" }).success).toBe(false);
  });

  it("removes escape sequences from team note titles and bodies on arrival", () => {
    const item = { id: "m1", title: "Deploy\x1b]52;c;QUJD\x07 notes\n", body: "line\x1b[2J one\nline two\x07", scope: "org", updatedAt: 1 };
    expect(TeamMemoryItemSchema.parse(item)).toMatchObject({ title: "Deploy notes ", body: "line one\nline two" });
  });

  it("sanitises and merges session context uses idempotently", () => {
    const uses = sanitizeSessionContextUses([{ id: "m1", how: "cited", at: 1, why: "  shaped it " }, { id: "", how: "cited", at: 1 }, { id: "m2", how: "guess", at: 1 }]);
    expect(uses).toEqual([{ id: "m1", how: "cited", at: 1, why: "shaped it" }]);
    expect(mergeSessionContextUses(uses, [{ id: "m1", how: "cited", at: 5 }, { id: "m1", how: "search", at: 5 }])).toHaveLength(2);
  });

  it("merges only unseen uses, the first per (id, how), and stops at the cap", () => {
    const incoming = [
      { id: "a", how: "search" as const, at: 1 },
      { id: "a", how: "search" as const, at: 2 },
      { id: "b", how: "cited" as const, at: 3 },
    ];
    expect(mergeSessionContextUses([], incoming)).toEqual([incoming[0], incoming[2]]);
    const full = Array.from({ length: SESSION_CONTEXT_LIMITS.used }, (_, i) => ({ id: `n${i}`, how: "cited" as const, at: i }));
    expect(mergeSessionContextUses(full, incoming)).toEqual(full);
    expect(mergeSessionContextUses(full.slice(1), incoming)).toEqual([...full.slice(1), incoming[0]]);
    expect(sanitizeSessionContextUses("nope")).toEqual([]);
  });
});
