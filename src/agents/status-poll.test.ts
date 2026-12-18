import { describe, expect, it } from "vitest";
import {
  HOOK_TRUST_MS,
  PERMISSION_HOOK_TRUST_MS,
  WAITING_TO_RUNNING_HOLD_MS,
  polledStatusChange,
  type StatusPollInput,
} from "./status-poll.js";

const input = (over: Partial<StatusPollInput>): StatusPollInput => ({
  current: "running",
  detected: "waiting_input",
  sidebandActive: false,
  msSinceHook: Number.POSITIVE_INFINITY,
  msSinceStatusChange: 60_000,
  ...over,
});

describe("polledStatusChange", () => {
  it("returns null when the screen agrees with the status, so hook detail is kept", () => {
    expect(polledStatusChange(input({ current: "running", detected: "running", sidebandActive: true, msSinceHook: 60_000 }))).toBeNull();
  });

  it("never leaves exited or idle", () => {
    expect(polledStatusChange(input({ current: "exited", detected: "running" }))).toBeNull();
    expect(polledStatusChange(input({ current: "idle", detected: "running" }))).toBeNull();
  });

  it("without hooks, follows the screen", () => {
    expect(polledStatusChange(input({ current: "running", detected: "waiting_input" }))).toBe("waiting_input");
    expect(polledStatusChange(input({ current: "waiting_input", detected: "running" }))).toBe("running");
  });

  it("without hooks, holds waiting_input briefly before output flips it back to running", () => {
    const soon = input({ current: "waiting_input", detected: "running", msSinceStatusChange: WAITING_TO_RUNNING_HOLD_MS - 1 });
    expect(polledStatusChange(soon)).toBeNull();
  });

  it("with hooks, leaves the status to a recent hook", () => {
    expect(polledStatusChange(input({ sidebandActive: true, msSinceHook: HOOK_TRUST_MS - 1 }))).toBeNull();
  });

  it("with hooks, catches a turn that ended without a Stop hook soon after the trust window", () => {
    expect(polledStatusChange(input({ sidebandActive: true, msSinceHook: HOOK_TRUST_MS }))).toBe("waiting_input");
  });

  it("with hooks, never moves waiting_input back to running (UserPromptSubmit does that)", () => {
    const flicker = input({ current: "waiting_input", detected: "running", sidebandActive: true, msSinceHook: 60_000 });
    expect(polledStatusChange(flicker)).toBeNull();
  });

  it("with hooks, keeps a permission prompt for the longer permission window", () => {
    const base = { current: "waiting_permission" as const, detected: "waiting_input" as const, sidebandActive: true };
    expect(polledStatusChange(input({ ...base, msSinceHook: PERMISSION_HOOK_TRUST_MS - 1 }))).toBeNull();
    expect(polledStatusChange(input({ ...base, msSinceHook: PERMISSION_HOOK_TRUST_MS }))).toBe("waiting_input");
    expect(polledStatusChange(input({ ...base, detected: "running", msSinceHook: PERMISSION_HOOK_TRUST_MS }))).toBe("running");
  });
});
