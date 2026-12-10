import { describe, expect, it } from "vitest";
import stringWidth from "string-width";
import { stripAnsi } from "../../strip-ansi.js";
import type { SessionState } from "../../store/app-store.js";
import { describeEntry } from "../../orchestrator/activity-log.js";
import { feedRow, wrapMessage } from "./orchestrator-feed.js";
import { describeSessionActivity, overviewDetailLine } from "./session-overview-row.js";

const base: SessionState = { id: "session-1", driverName: "claude", displayName: "Claude Code", cwd: "/work/app", status: "running" };

describe("describeSessionActivity", () => {
  it("prefers the current tool while running", () => {
    expect(describeSessionActivity({ ...base, currentTool: "Bash", detailedStatus: { state: "running", detail: "tool_use" } })).toBe("Bash");
  });

  it("falls back to the detailed status, then to the status", () => {
    expect(describeSessionActivity({ ...base, detailedStatus: { state: "running", detail: "thinking" } })).toBe("thinking");
    expect(describeSessionActivity({ ...base, status: "waiting_input", detailedStatus: { state: "waiting_input", detail: "ask_question" } })).toBe("asking");
    expect(describeSessionActivity(base)).toBe("working");
    expect(describeSessionActivity({ ...base, status: "starting" })).toBe("starting");
  });

  it("ignores a detailed status that lags behind the status", () => {
    expect(describeSessionActivity({ ...base, status: "waiting_input", detailedStatus: { state: "running", detail: "thinking" } })).toBe("waiting");
  });

  it("says when a session waits for a permission, and for what", () => {
    expect(describeSessionActivity({ ...base, status: "waiting_permission" })).toBe("permission");
    expect(describeSessionActivity({ ...base, status: "waiting_permission", currentTool: "Write" })).toBe("permission: Write");
  });

  it("describes exits", () => {
    expect(describeSessionActivity({ ...base, status: "exited", exitCode: 0 })).toBe("finished");
    expect(describeSessionActivity({ ...base, status: "exited", exitCode: 2 })).toBe("exit 2");
    expect(describeSessionActivity({ ...base, status: "exited" })).toBe("exited");
  });
});

describe("describeEntry", () => {
  it("is compact: short action names, a mark for refusals and errors, #N for session ids", () => {
    expect(describeEntry({ at: 0, type: "tool", action: "start_session", outcome: "ok", detail: "session-4 claude in /work/app" })).toBe("start #4 claude in /work/app");
    expect(describeEntry({ at: 0, type: "tool", action: "stop_session", outcome: "refused", detail: "you cannot stop the orchestrator session" })).toBe("stop ✗ you cannot stop the orchestrator session");
    expect(describeEntry({ at: 0, type: "tool", action: "notify_user", outcome: "error", detail: "slack down" })).toBe("notify ! slack down");
    expect(describeEntry({ at: 0, type: "wake", action: "wake", outcome: "info", detail: "2 event(s)" })).toBe("wake 2 event(s)");
    expect(describeEntry({ at: 0, type: "tool", action: "list_sessions", outcome: "ok" })).toBe("list");
  });
});

describe("overview and feed rows", () => {
  it("tells two sessions in the same folder apart by agent and activity", () => {
    const a = overviewDetailLine({ ...base, currentTool: "Edit" }, 40);
    const b = overviewDetailLine({ ...base, id: "session-2", driverName: "codex", status: "waiting_input" }, 40);
    expect(a).toBe("claude · Edit");
    expect(b).toBe("codex · waiting");
  });

  it("never exceeds the row width", () => {
    const line = overviewDetailLine({ ...base, currentTool: "mcp__some_server__a_very_long_tool_name" }, 18);
    expect(stringWidth(line)).toBeLessThanOrEqual(18);
    expect(overviewDetailLine(base, 0)).toBe("");
  });

  it("renders a feed row with its time, cut to the width", () => {
    const at = new Date(2026, 0, 2, 9, 7).getTime();
    const row = feedRow({ at, text: "start #4 claude in /work/app", level: "info" }, 20);
    expect(stripAnsi(row)).toBe("09:07 start #4 claud");
    expect(stripAnsi(feedRow({ at, text: "stop ✗ no", level: "refused" }, 40))).toBe("09:07 stop ✗ no");
  });

  it("wraps a message into a bounded number of rows", () => {
    expect(wrapMessage("The gemini driver cannot run the orchestrator", 20, 5)).toEqual(["The gemini driver", "cannot run the", "orchestrator"]);
    const cut = wrapMessage("one two three four five six seven eight nine ten", 8, 2);
    expect(cut).toHaveLength(2);
    expect(cut[1]?.endsWith("…")).toBe(true);
    expect(cut.every((r) => r.length <= 8)).toBe(true);
    expect(wrapMessage("abcdefghijkl", 5, 5)).toEqual(["abcde", "fghij", "kl"]);
    expect(wrapMessage("x", 0, 5)).toEqual([]);
  });
});
