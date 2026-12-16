import { describe, expect, it } from "vitest";
import {
  answerResultError,
  boundedText,
  describeAnswerError,
  describeStreamError,
  errorMessage,
  isRecord,
  parseRelayFrame,
  reconnectDelay,
  RECONNECT_MAX_MS,
} from "./team-messages.js";

describe("team messages", () => {
  it("describes known answer errors and passes unknown codes through", () => {
    expect(describeAnswerError("timeout")).toBe("no reply from the relay");
    expect(describeAnswerError("weird_code")).toBe("weird_code");
  });

  it("describes known stream errors and wraps unknown codes", () => {
    expect(describeStreamError("not_member")).toBe("You are not a member of this workspace (flaio workspace use …)");
    expect(describeStreamError("boom")).toBe("Workspace stream refused (boom)");
  });

  it("tells records from arrays and null", () => {
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);
  });

  it("keeps bounded non-empty strings only", () => {
    expect(boundedText("abc", 3)).toBe("abc");
    expect(boundedText("abcd", 3)).toBeNull();
    expect(boundedText("")).toBeNull();
    expect(boundedText(42)).toBeNull();
  });

  it("reads error messages from errors and other values", () => {
    expect(errorMessage(new Error("nope"))).toBe("nope");
    expect(errorMessage("plain")).toBe("plain");
  });

  it("parses JSON frames and refuses malformed ones", () => {
    expect(parseRelayFrame('{"type":"relay_ping"}')).toEqual({ message: { type: "relay_ping" } });
    expect(parseRelayFrame("null")).toEqual({ message: null });
    expect(parseRelayFrame("{not json")).toBeNull();
  });

  it("doubles the reconnect delay up to the cap", () => {
    expect(reconnectDelay(0, 1000)).toBe(1000);
    expect(reconnectDelay(3, 1000)).toBe(8000);
    expect(reconnectDelay(5, 1000)).toBe(RECONNECT_MAX_MS);
    expect(reconnectDelay(50, 10)).toBe(320);
  });

  it("falls back to 'failed' for an answer result without an error code", () => {
    expect(answerResultError("not_allowed")).toBe("not_allowed");
    expect(answerResultError("")).toBe("failed");
    expect(answerResultError(undefined)).toBe("failed");
  });
});
