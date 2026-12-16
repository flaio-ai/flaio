import { describe, expect, it } from "vitest";
import type { AgentStatus } from "../drivers/base-driver.js";
import type { DetailedStatus, HookEvent } from "../sideband/status-resolver.js";
import type { AttentionResolution, SessionAttention } from "../../contracts/live-sessions.js";
import { AttentionTracker, readScreen, type AnswerTarget } from "./tracker.js";

function makeTracker(driverName = "claude") {
  let n = 0;
  const tracker = new AttentionTracker({ driverName, now: () => 5, newId: () => `r${++n}`, submitDelayMs: 0, sleep: async () => {} });
  const changes: SessionAttention[][] = [];
  const resolved: AttentionResolution[][] = [];
  tracker.on("change", (list: SessionAttention[], r: AttentionResolution[]) => {
    changes.push(list);
    resolved.push(r);
  });
  return { tracker, changes, resolved };
}

class FakeTarget implements AnswerTarget {
  written: string[] = [];
  constructor(
    public status: AgentStatus,
    public detailedStatus: DetailedStatus = { state: "idle" },
  ) {}
  write(data: string): void {
    this.written.push(data);
  }
}

const permission = (tool = "Bash"): HookEvent => ({
  hook: "PermissionRequest",
  toolName: tool,
  raw: { tool_name: tool, tool_input: { command: "npm test" } },
});

describe("AttentionTracker", () => {
  it("emits the open set on open and on clear, and not for no-ops", () => {
    const { tracker, changes } = makeTracker();
    tracker.onHook(permission());
    tracker.onHook({ hook: "Notification", notificationType: "permission_prompt", raw: { message: "needs permission" } });
    tracker.onHook({ hook: "PostToolUse", toolName: "Bash" });
    tracker.onHook({ hook: "PostToolUse", toolName: "Bash" });
    expect(changes).toHaveLength(2);
    expect(changes[0]).toEqual([{ kind: "approval", text: "Allow Bash: npm test?", requestId: "r1", createdAt: 5, toolName: "Bash" }]);
    expect(changes[1]).toEqual([]);
  });

  it("injects an allow into the PTY and removes the item", async () => {
    const { tracker, changes } = makeTracker();
    tracker.onHook(permission());
    const target = new FakeTarget("waiting_permission");
    await expect(tracker.answer("r1", { type: "allow" }, target)).resolves.toEqual({ ok: true });
    expect(target.written).toEqual(["1"]);
    expect(tracker.list()).toEqual([]);
    expect(changes.at(-1)).toEqual([]);
  });

  it("types a text answer at the prompt and presses Enter", async () => {
    const { tracker } = makeTracker("codex");
    tracker.onStatus("waiting_input", () => ["Should I push the branch?", "> "]);
    const [item] = tracker.list();
    const target = new FakeTarget("waiting_input", { state: "waiting_input", detail: "prompt" });
    await expect(tracker.answer(item?.requestId ?? "", { type: "text", text: "yes\u001b[A please" }, target)).resolves.toEqual({ ok: true });
    // Control characters are stripped: an answer can never act as a key press.
    expect(target.written).toEqual(["yes[A please", "\r"]);
  });

  it("refuses unknown requests, bad answers and options that were not offered", async () => {
    const { tracker } = makeTracker();
    tracker.onHook({
      hook: "PreToolUse",
      toolName: "AskUserQuestion",
      raw: { tool_input: { questions: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }] } },
    });
    const target = new FakeTarget("running");
    expect(await tracker.answer("nope", { type: "allow" }, target)).toEqual({ ok: false, error: "unknown_request" });
    expect(await tracker.answer("r1", { type: "bogus" }, target)).toEqual({ ok: false, error: "invalid_answer" });
    expect(await tracker.answer("r1", { type: "option", option: "C" }, target)).toEqual({ ok: false, error: "invalid_answer" });
    expect(await tracker.answer("r1", { type: "allow" }, target)).toEqual({ ok: false, error: "not_supported" });
    expect(target.written).toEqual([]);
    expect(await tracker.answer("r1", { type: "option", option: "B" }, target)).toEqual({ ok: true });
    expect(target.written).toEqual(["2"]);
  });

  it("refuses a stale answer when the session no longer shows the prompt", async () => {
    const { tracker } = makeTracker();
    tracker.onHook({ hook: "Stop", raw: { last_assistant_message: "Merge it?" } });
    expect(await tracker.answer("r1", { type: "text", text: "yes" }, new FakeTarget("running"))).toEqual({ ok: false, error: "stale" });
    expect(await tracker.answer("r1", { type: "text", text: "yes" }, new FakeTarget("exited"))).toEqual({ ok: false, error: "stale" });
    expect(tracker.list()).toHaveLength(1);
  });

  it("does not answer the same request twice", async () => {
    const { tracker } = makeTracker();
    tracker.onHook(permission());
    const target = new FakeTarget("waiting_permission");
    const [a, b] = await Promise.all([tracker.answer("r1", { type: "allow" }, target), tracker.answer("r1", { type: "allow" }, target)]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect(target.written).toEqual(["1"]);
  });

  it("reports a write failure and keeps the item", async () => {
    const { tracker } = makeTracker();
    tracker.onHook(permission());
    const target: AnswerTarget = {
      status: "waiting_permission",
      detailedStatus: { state: "waiting_permission", detail: "tool_approval" },
      write: () => {
        throw new Error("pty closed");
      },
    };
    expect(await tracker.answer("r1", { type: "allow" }, target)).toEqual({ ok: false, error: "write_failed" });
    expect(tracker.list()).toHaveLength(1);
  });

  it("says why items left the set", async () => {
    const { tracker, resolved } = makeTracker();
    tracker.onHook(permission());
    expect(resolved.at(-1)).toEqual([]);
    // The person approved in the terminal: the tool ran.
    tracker.onHook({ hook: "PostToolUse", toolName: "Bash" });
    expect(resolved.at(-1)).toEqual([{ requestId: "r1", reason: "answered_local", at: 5 }]);

    tracker.onHook({ hook: "Stop", raw: { last_assistant_message: "Ship it?" } });
    tracker.onHook(permission());
    expect(resolved.at(-1)).toEqual([{ requestId: "r2", reason: "superseded", at: 5 }]);

    await tracker.answer("r3", { type: "allow" }, new FakeTarget("waiting_permission"));
    expect(resolved.at(-1)).toEqual([{ requestId: "r3", reason: "answered_remote", at: 5 }]);

    tracker.onHook(permission());
    tracker.clear();
    expect(resolved.at(-1)).toEqual([{ requestId: "r4", reason: "session_ended", at: 5 }]);
  });

  it("survives a screen reader that throws", () => {
    const { tracker } = makeTracker("gemini");
    tracker.onStatus("waiting_permission", () => {
      throw new Error("disposed");
    });
    expect(tracker.list()[0]?.text).toBe("Permission needed");
    tracker.clear();
    expect(tracker.list()).toEqual([]);
  });
});

describe("readScreen", () => {
  it("returns the screen lines", () => {
    expect(readScreen(() => ["a", "b"])).toEqual(["a", "b"]);
  });

  it("is empty when reading the screen throws", () => {
    expect(
      readScreen(() => {
        throw new Error("gone");
      }),
    ).toEqual([]);
  });
});
