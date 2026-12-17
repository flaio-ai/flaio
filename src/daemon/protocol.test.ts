import { describe, expect, it } from "vitest";
import { parseHookMessage, payloadSessionId, parseJsonLine } from "./protocol.js";

const env = { v: 1, claudePid: 7, entrypoint: "cli", flaioParentSessionId: "", payload: { session_id: "abc" } };

describe("parseJsonLine", () => {
  it("parses a JSON line", () => {
    expect(parseJsonLine('{"a":1}')).toEqual({ a: 1 });
  });

  it("returns undefined for malformed or empty input", () => {
    expect(parseJsonLine("{oops")).toBeUndefined();
    expect(parseJsonLine("")).toBeUndefined();
  });
});

describe("parseHookMessage", () => {
  it("parses the four request types", () => {
    expect(parseHookMessage(JSON.stringify({ ...env, type: "event", hook: "Stop" }))).toMatchObject({ type: "event", hook: "Stop", claudePid: 7 });
    expect(parseHookMessage(JSON.stringify({ ...env, type: "session_start" }))?.type).toBe("session_start");
    expect(parseHookMessage(JSON.stringify({ ...env, type: "permission_request", requestId: "r-1" }))).toMatchObject({ requestId: "r-1" });
    expect(parseHookMessage(JSON.stringify({ ...env, type: "await_reply", sessionId: "abc" }))).toMatchObject({ sessionId: "abc" });
  });

  it("rejects malformed or foreign input", () => {
    expect(parseHookMessage("nope")).toBeNull();
    expect(parseHookMessage(JSON.stringify({ ...env, v: 2, type: "event", hook: "Stop" }))).toBeNull();
    expect(parseHookMessage(JSON.stringify({ ...env, type: "event", hook: "Stop; rm" }))).toBeNull();
    expect(parseHookMessage(JSON.stringify({ ...env, type: "permission_request", requestId: "../x y" }))).toBeNull();
    expect(parseHookMessage(JSON.stringify({ ...env, type: "await_reply" }))).toBeNull();
    expect(parseHookMessage(JSON.stringify({ ...env, payload: [], type: "event", hook: "Stop" }))).toBeNull();
    expect(parseHookMessage(JSON.stringify({ ...env, type: "other" }))).toBeNull();
  });

  it("normalises bad pids and parent ids", () => {
    const m = parseHookMessage(JSON.stringify({ ...env, claudePid: -3, flaioParentSessionId: "a b", type: "session_start" }));
    expect(m).toMatchObject({ claudePid: 0, flaioParentSessionId: "" });
  });

  it("reads only sane session ids", () => {
    expect(payloadSessionId({ session_id: "4615bac3-aa" })).toBe("4615bac3-aa");
    expect(payloadSessionId({ session_id: "../../etc" })).toBeNull();
    expect(payloadSessionId({})).toBeNull();
  });
});
