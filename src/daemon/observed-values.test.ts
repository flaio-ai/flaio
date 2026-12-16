import { describe, expect, it } from "vitest";
import type { SessionAttention } from "../contracts/live-sessions.js";
import { newObservedSession, type ObservedSession, type OpenItem } from "./observed-session-model.js";
import {
  appendResolution,
  firstQuestionText,
  inBatches,
  leastRecentlyActive,
  mapWith,
  mapWithNewest,
  mapWithout,
  matchingPermissionIds,
  sameStatus,
  sessionOfProcess,
  setWithNewest,
} from "./observed-values.js";

function session(sessionId: string, claudePid: number, cwd: string, lastEventAt: number): ObservedSession {
  const s = newObservedSession({ sessionId, claudeSessionId: `c-${sessionId}`, claudePid, cwd, transcriptPath: null, entrypoint: "cli", parentSessionId: null, now: 0 });
  return { ...s, lastEventAt };
}

function item(requestId: string, channel: OpenItem["ctx"]["channel"], toolName?: string, toolInputKey?: string): OpenItem {
  const attention: SessionAttention = { kind: "approval", text: "?", requestId, createdAt: 0 };
  return { attention, ctx: { channel }, conn: null, toolName, toolInputKey };
}

describe("map and set helpers", () => {
  it("mapWith keeps an existing key in place and adds a new one last", () => {
    const m = new Map([["a", 1], ["b", 2]]);
    expect([...mapWith(m, "a", 9)]).toEqual([["a", 9], ["b", 2]]);
    expect([...mapWith(m, "c", 3)]).toEqual([["a", 1], ["b", 2], ["c", 3]]);
    expect([...m]).toEqual([["a", 1], ["b", 2]]);
  });

  it("mapWithout drops the keys and ignores unknown ones", () => {
    const m = new Map([["a", 1], ["b", 2], ["c", 3]]);
    expect([...mapWithout(m, "a", "c", "x")]).toEqual([["b", 2]]);
    expect([...mapWithout(new Map<string, number>())]).toEqual([]);
  });

  it("mapWithNewest moves the key last and keeps only the newest entries", () => {
    const m = new Map([["a", 1], ["b", 2], ["c", 3]]);
    expect([...mapWithNewest(m, "a", 7, 3)]).toEqual([["b", 2], ["c", 3], ["a", 7]]);
    expect([...mapWithNewest(m, "d", 4, 3)]).toEqual([["b", 2], ["c", 3], ["d", 4]]);
  });

  it("setWithNewest adds last, keeps the newest values and leaves a known value where it is", () => {
    const s = new Set(["a", "b"]);
    expect([...setWithNewest(s, "c", 2)]).toEqual(["b", "c"]);
    expect(setWithNewest(s, "a", 2)).toBe(s);
  });
});

describe("appendResolution", () => {
  it("replaces an earlier resolution of the same request and appends", () => {
    const next = appendResolution([{ requestId: "r1", reason: "superseded", at: 1 }, { requestId: "r2", reason: "superseded", at: 2 }], { requestId: "r1", reason: "answered_remote", at: 3 }, 10);
    expect(next.map((r) => r.requestId)).toEqual(["r2", "r1"]);
    expect(next[1]?.reason).toBe("answered_remote");
  });

  it("keeps only the newest `max`", () => {
    const next = appendResolution([{ requestId: "r1", reason: "superseded", at: 1 }], { requestId: "r2", reason: "superseded", at: 2 }, 1);
    expect(next.map((r) => r.requestId)).toEqual(["r2"]);
  });
});

describe("sameStatus", () => {
  const working = { agentStatus: "running" as const, detailed: { state: "thinking" as const }, toolName: undefined };
  it("is true for an equal status", () => {
    expect(sameStatus(working, { ...working, detailed: { ...working.detailed } })).toBe(true);
  });

  it("is false without a previous status or when the tool changes", () => {
    expect(sameStatus(null, working)).toBe(false);
    expect(sameStatus(working, { ...working, toolName: "Bash" })).toBe(false);
  });
});

describe("session lookups", () => {
  it("leastRecentlyActive picks the oldest, the first on ties", () => {
    const a = session("a", 1, "/x", 5);
    const b = session("b", 2, "/x", 3);
    const c = session("c", 3, "/x", 3);
    expect(leastRecentlyActive([a, b, c])).toBe(b);
    expect(leastRecentlyActive([])).toBeNull();
  });

  it("sessionOfProcess prefers the session in cwd, else the most recently active one", () => {
    const a = session("a", 7, "/one", 9);
    const b = session("b", 7, "/two", 1);
    const other = session("c", 8, "/two", 99);
    expect(sessionOfProcess([a, b, other], 7, "/two")).toBe("b");
    expect(sessionOfProcess([a, b, other], 7, "/three")).toBe("a");
    expect(sessionOfProcess([a, b, other], 7, "")).toBe("a");
  });

  it("sessionOfProcess is null without a pid or a matching process", () => {
    expect(sessionOfProcess([session("a", 7, "/one", 1)], 0, "/one")).toBeNull();
    expect(sessionOfProcess([session("a", 7, "/one", 1)], 9, "/one")).toBeNull();
  });
});

describe("matchingPermissionIds", () => {
  it("prefers the exact call, else any open call of the tool; prompt items never match", () => {
    const items = [item("p1", "permission", "Bash", "k1"), item("p2", "permission", "Bash", "k2"), item("q", "prompt", "Bash", "k1")];
    expect([...matchingPermissionIds(items, "Bash", "k2")]).toEqual(["p2"]);
    expect([...matchingPermissionIds(items, "Bash", "k9")]).toEqual(["p1", "p2"]);
  });

  it("is empty when nothing is open for the tool", () => {
    expect([...matchingPermissionIds([], "Bash", "k")]).toEqual([]);
    expect([...matchingPermissionIds([item("p1", "permission", "Edit", "k")], null, "k")]).toEqual([]);
  });
});

describe("firstQuestionText", () => {
  it("reads the first question", () => {
    expect(firstQuestionText({ questions: [{ question: "Which?" }, { question: "Other" }] })).toBe("Which?");
  });

  it("is undefined for missing or malformed questions", () => {
    expect(firstQuestionText({})).toBeUndefined();
    expect(firstQuestionText({ questions: [] })).toBeUndefined();
    expect(firstQuestionText({ questions: [{ question: 3 }] })).toBeUndefined();
    expect(firstQuestionText({ questions: "x" })).toBeUndefined();
  });
});

describe("inBatches", () => {
  it("cuts into consecutive batches", () => {
    expect(inBatches([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });

  it("yields no batch for no items", () => {
    expect(inBatches([], 3)).toEqual([]);
  });
});
