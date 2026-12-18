import { describe, expect, it } from "vitest";
import {
  isSameDetailedStatus,
  resolveFromClaudeHook,
  resolveFromCopilotHook,
  resolveFromGeminiHook,
  type HookEvent,
} from "./status-resolver.js";

const claude = (hook: string, raw: Record<string, unknown> = {}): HookEvent => ({ hook, raw: { hook, ...raw } });

describe("resolveFromClaudeHook: conversation start and end", () => {
  it("SessionEnd changes nothing: /resume and /clear end a conversation, not the process", () => {
    expect(resolveFromClaudeHook(claude("SessionEnd", { reason: "resume" }))).toBeNull();
    expect(resolveFromClaudeHook(claude("SessionEnd", { reason: "clear" }))).toBeNull();
    expect(resolveFromClaudeHook(claude("SessionEnd", { reason: "prompt_input_exit" }))).toBeNull();
  });

  it("SessionStart from startup, resume or clear leaves Claude at its prompt", () => {
    ["startup", "resume", "clear", undefined].forEach((source) => {
      expect(resolveFromClaudeHook(claude("SessionStart", { source }))).toEqual({
        agentStatus: "waiting_input",
        detailed: { state: "waiting_input", detail: "prompt" },
      });
    });
  });

  it("SessionStart after a compact keeps the current status (it happens mid-turn too)", () => {
    expect(resolveFromClaudeHook(claude("SessionStart", { source: "compact" }))).toBeNull();
  });
});

describe("Gemini and Copilot session end", () => {
  it("never reports exited from a hook", () => {
    expect(resolveFromGeminiHook({ hook: "SessionEnd" })).toBeNull();
    expect(resolveFromCopilotHook({ hook: "sessionEnd" })).toBeNull();
  });
});

describe("isSameDetailedStatus", () => {
  it("tells a change of detail within one state apart", () => {
    expect(isSameDetailedStatus({ state: "running", detail: "thinking" }, { state: "running", detail: "thinking" })).toBe(true);
    expect(isSameDetailedStatus({ state: "running", detail: "thinking" }, { state: "running", detail: "subagent" })).toBe(false);
    expect(isSameDetailedStatus({ state: "exited" }, { state: "exited" })).toBe(true);
    expect(isSameDetailedStatus(undefined, { state: "idle" })).toBe(false);
    expect(isSameDetailedStatus(undefined, undefined)).toBe(true);
  });
});
