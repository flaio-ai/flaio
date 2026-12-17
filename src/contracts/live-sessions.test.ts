import { describe, expect, it } from "vitest";
import {
  LIVE_SESSION_LIMITS,
  planProgress,
  sanitizeAttentionAnswer,
  sanitizeAttentionResolutions,
  sanitizeObservedSessionInfo,
  sanitizeObservedTranscriptEvents,
  sanitizeOrchestratorPlan,
  sanitizeOwnerName,
  sanitizeSessionAttention,
  sanitizeSessionAttentionList,
} from "./live-sessions.js";

const question = { kind: "question", text: "Which DB?", options: ["Postgres", "SQLite"], requestId: "r1", createdAt: 10 };

describe("sanitizeSessionAttention", () => {
  it("keeps a well-formed item", () => {
    expect(sanitizeSessionAttention(question)).toEqual(question);
  });

  it("keeps the tool name of an approval", () => {
    expect(sanitizeSessionAttention({ kind: "approval", text: "Run rm?", requestId: "r2", createdAt: 1, toolName: "Bash" })).toEqual({
      kind: "approval",
      text: "Run rm?",
      requestId: "r2",
      createdAt: 1,
      toolName: "Bash",
    });
  });

  it.each([
    ["unknown kind", { ...question, kind: "nag" }],
    ["missing requestId", { ...question, requestId: undefined }],
    ["oversized requestId", { ...question, requestId: "x".repeat(LIVE_SESSION_LIMITS.id + 1) }],
    ["empty text", { ...question, text: "   " }],
    ["negative createdAt", { ...question, createdAt: -1 }],
    ["NaN createdAt", { ...question, createdAt: Number.NaN }],
    ["not an object", "question"],
    ["null", null],
    ["array", [question]],
  ])("rejects %s", (_label, input) => {
    expect(sanitizeSessionAttention(input)).toBeNull();
  });

  it("cuts long text and options, drops bad options and caps their number", () => {
    const out = sanitizeSessionAttention({
      ...question,
      text: "a".repeat(LIVE_SESSION_LIMITS.text + 50),
      options: [1, "", "b".repeat(LIVE_SESSION_LIMITS.option + 5), ...Array.from({ length: 20 }, (_, i) => `o${i}`)],
    });
    expect(out?.text).toHaveLength(LIVE_SESSION_LIMITS.text);
    expect(out?.options).toHaveLength(LIVE_SESSION_LIMITS.options);
    expect(out?.options?.[0]).toHaveLength(LIVE_SESSION_LIMITS.option);
  });

  it("omits options when none survive", () => {
    expect(sanitizeSessionAttention({ ...question, options: [null, ""] })).not.toHaveProperty("options");
  });
});

describe("sanitizeSessionAttentionList", () => {
  it("drops invalid items and duplicate request ids", () => {
    const list = sanitizeSessionAttentionList([question, { ...question, text: "dup" }, { kind: "bad" }, { ...question, requestId: "r9" }]);
    expect(list.map((a) => a.requestId)).toEqual(["r1", "r9"]);
    expect(list[0]?.text).toBe("Which DB?");
  });

  it("caps the open set and treats non-arrays as empty", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ ...question, requestId: `r${i}` }));
    expect(sanitizeSessionAttentionList(many)).toHaveLength(LIVE_SESSION_LIMITS.attentionPerSession);
    expect(sanitizeSessionAttentionList("nope")).toEqual([]);
  });
});

describe("sanitizeAttentionAnswer", () => {
  it("accepts allow, deny (with and without reason), option and text", () => {
    expect(sanitizeAttentionAnswer({ type: "allow", extra: 1 })).toEqual({ type: "allow" });
    expect(sanitizeAttentionAnswer({ type: "deny" })).toEqual({ type: "deny" });
    expect(sanitizeAttentionAnswer({ type: "deny", reason: " no " })).toEqual({ type: "deny", reason: "no" });
    expect(sanitizeAttentionAnswer({ type: "option", option: "Postgres" }, ["Postgres"])).toEqual({ type: "option", option: "Postgres" });
    expect(sanitizeAttentionAnswer({ type: "text", text: "use pg" })).toEqual({ type: "text", text: "use pg" });
  });

  it("rejects an option that was not offered", () => {
    expect(sanitizeAttentionAnswer({ type: "option", option: "MySQL" }, ["Postgres"])).toBeNull();
  });

  it.each([
    ["unknown type", { type: "maybe" }],
    ["empty text", { type: "text", text: "  " }],
    ["non-string option", { type: "option", option: 3 }],
    ["not an object", "allow"],
  ])("rejects %s", (_label, input) => {
    expect(sanitizeAttentionAnswer(input)).toBeNull();
  });

  it("cuts long free text", () => {
    const out = sanitizeAttentionAnswer({ type: "text", text: "x".repeat(LIVE_SESSION_LIMITS.text + 1) });
    expect(out).toEqual({ type: "text", text: "x".repeat(LIVE_SESSION_LIMITS.text) });
  });
});

describe("sanitizeOrchestratorPlan", () => {
  const plan = {
    updatedAt: 5,
    steps: [
      { id: "s1", title: "Schema", status: "done", childSessionId: "w1", prNumber: 12 },
      { id: "s2", title: "API", status: "running", childSessionId: "orch" },
      { id: "s1", title: "dup", status: "pending" },
      { id: "s3", title: "UI", status: "exploded" },
      { id: "s4", title: "", status: "pending" },
      { id: "s5", title: "Docs", status: "blocked", prNumber: 1.5 },
    ],
  };

  it("keeps valid steps, drops bad and duplicate ones, and never lets a step point at the orchestrator", () => {
    expect(sanitizeOrchestratorPlan(plan, "orch")).toEqual({
      updatedAt: 5,
      steps: [
        { id: "s1", title: "Schema", status: "done", childSessionId: "w1", prNumber: 12 },
        { id: "s2", title: "API", status: "running" },
        { id: "s5", title: "Docs", status: "blocked" },
      ],
    });
  });

  it("rejects something that is not a plan", () => {
    expect(sanitizeOrchestratorPlan({ steps: "x", updatedAt: 1 })).toBeNull();
    expect(sanitizeOrchestratorPlan({ steps: [] })).toBeNull();
    expect(sanitizeOrchestratorPlan(null)).toBeNull();
  });

  it("caps the number of steps", () => {
    const steps = Array.from({ length: 80 }, (_, i) => ({ id: `s${i}`, title: "t", status: "pending" }));
    expect(sanitizeOrchestratorPlan({ steps, updatedAt: 1 })?.steps).toHaveLength(LIVE_SESSION_LIMITS.planSteps);
  });

  it("counts progress per status", () => {
    const sanitized = sanitizeOrchestratorPlan(plan, "orch");
    if (!sanitized) throw new Error("plan expected");
    expect(planProgress(sanitized)).toEqual({ pending: 0, running: 1, blocked: 1, done: 1, failed: 0, total: 3 });
  });
});

describe("sanitizeObservedTranscriptEvents", () => {
  it("keeps valid events and drops bad ones", () => {
    expect(
      sanitizeObservedTranscriptEvents([
        { id: "e1", role: "user", text: "hi", at: 1 },
        { id: "e2", role: "tool", text: "ls", at: 2, toolName: "Bash" },
        { id: "e3", role: "system", text: "x", at: 3 },
        { id: "e4", role: "assistant", text: "", at: 4 },
        { role: "assistant", text: "no id", at: 5 },
      ]),
    ).toEqual([
      { id: "e1", role: "user", text: "hi", at: 1 },
      { id: "e2", role: "tool", text: "ls", at: 2, toolName: "Bash" },
    ]);
  });

  it("caps the batch and the text", () => {
    const events = Array.from({ length: 70 }, (_, i) => ({ id: `e${i}`, role: "assistant", text: "y".repeat(9000), at: i }));
    const out = sanitizeObservedTranscriptEvents(events);
    expect(out).toHaveLength(LIVE_SESSION_LIMITS.transcriptEventsPerMessage);
    expect(out[0]?.text).toHaveLength(LIVE_SESSION_LIMITS.transcriptText);
    expect(sanitizeObservedTranscriptEvents({})).toEqual([]);
  });
});

describe("sanitizeOwnerName", () => {
  it("trims, caps and nulls", () => {
    expect(sanitizeOwnerName("  Ada ")).toBe("Ada");
    expect(sanitizeOwnerName("z".repeat(500))).toHaveLength(LIVE_SESSION_LIMITS.ownerName);
    expect(sanitizeOwnerName("")).toBeNull();
    expect(sanitizeOwnerName(7)).toBeNull();
  });
});

describe("sanitizeAttentionResolutions", () => {
  it("keeps valid resolutions once per request", () => {
    expect(
      sanitizeAttentionResolutions([
        { requestId: "r1", reason: "answered_local", at: 3 },
        { requestId: "r1", reason: "superseded", at: 4 },
        { requestId: "r2", reason: "forgotten", at: 4 },
        { requestId: "", reason: "superseded", at: 4 },
        { requestId: "r3", reason: "answered_remote", at: -1 },
        { requestId: "r4", reason: "session_ended", at: 5 },
      ]),
    ).toEqual([
      { requestId: "r1", reason: "answered_local", at: 3 },
      { requestId: "r4", reason: "session_ended", at: 5 },
    ]);
    expect(sanitizeAttentionResolutions(undefined)).toEqual([]);
  });
});

describe("sanitizeObservedSessionInfo", () => {
  it("keeps id, pid and entrypoint", () => {
    expect(sanitizeObservedSessionInfo({ claudeSessionId: "abc", claudePid: 42, entrypoint: "cli" })).toEqual({
      claudeSessionId: "abc",
      claudePid: 42,
      entrypoint: "cli",
    });
  });

  it("drops bad optional fields and rejects a missing id", () => {
    expect(sanitizeObservedSessionInfo({ claudeSessionId: "abc", claudePid: -1, entrypoint: "e".repeat(65) })).toEqual({ claudeSessionId: "abc" });
    expect(sanitizeObservedSessionInfo({ claudePid: 42 })).toBeNull();
    expect(sanitizeObservedSessionInfo("abc")).toBeNull();
  });
});

describe("first-per-key de-duplication and caps", () => {
  it("counts the attention cap over unique valid items, keeping the first of each requestId", () => {
    const items = [
      { kind: "bad" },
      ...Array.from({ length: 12 }, (_, i) => ({ ...question, requestId: `r${i % 11}`, text: `t${i}` })),
    ];
    const list = sanitizeSessionAttentionList(items);
    expect(list).toHaveLength(LIVE_SESSION_LIMITS.attentionPerSession);
    expect(list[0]).toMatchObject({ requestId: "r0", text: "t0" });
  });

  it("keeps the first resolution per requestId and skips one with a bad reason without blocking a later good one", () => {
    expect(
      sanitizeAttentionResolutions([
        { requestId: "r1", reason: "nope", at: 1 },
        { requestId: "r1", reason: "superseded", at: 2 },
        { requestId: "r1", reason: "session_ended", at: 3 },
      ]),
    ).toEqual([{ requestId: "r1", reason: "superseded", at: 2 }]);
  });

  it("returns empty progress for an empty plan", () => {
    expect(planProgress({ steps: [], updatedAt: 1 })).toEqual({ pending: 0, running: 0, blocked: 0, done: 0, failed: 0, total: 0 });
  });
});
