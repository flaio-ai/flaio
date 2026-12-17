import { describe, expect, it } from "vitest";
import { endReason, type ObservedEndContext } from "./observed-end.js";
import { ObservedSessionIndex } from "./observed-index.js";
import { PIDLESS_IDLE_MS, newObservedSession, type ObservedSession } from "./observed-session-model.js";

const ctx = (alive: boolean, now: number): ObservedEndContext => ({
  sessions: new ObservedSessionIndex(),
  env: { send: () => {}, now: () => now, log: () => {}, timer: () => ({ cancel: () => {} }), readTranscript: async () => ({ events: [], metadata: {}, offset: 0 }) },
  deps: { send: () => true, now: () => now, isAlive: () => alive },
});

const session = (claudePid: number): ObservedSession =>
  newObservedSession({ sessionId: "obs-1", claudeSessionId: "c-1", claudePid, cwd: "/w", transcriptPath: null, entrypoint: "cli", parentSessionId: null, now: 0 });

describe("endReason", () => {
  it("ends a session whose process is gone, or a pidless one idle too long", () => {
    expect(endReason(ctx(false, 0), session(42))).toBe("process_gone");
    expect(endReason(ctx(true, PIDLESS_IDLE_MS + 1), session(0))).toBe("idle");
  });

  it("keeps a live process and a pidless session at the idle boundary", () => {
    expect(endReason(ctx(true, PIDLESS_IDLE_MS * 2), session(42))).toBeNull();
    expect(endReason(ctx(true, PIDLESS_IDLE_MS), session(0))).toBeNull();
  });
});
