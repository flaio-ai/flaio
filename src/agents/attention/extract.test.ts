import { describe, expect, it } from "vitest";
import type { HookEvent } from "../sideband/status-resolver.js";
import {
  argsJson,
  lastQuestionIndex,
  optionLabels,
  capAttentionText,
  describeToolRequest,
  endsWithQuestion,
  extractFromClaudeHook,
  extractFromScreen,
  questionFromToolInput,
  type AttentionSignal,
} from "./extract.js";
import { LIVE_SESSION_LIMITS } from "../../contracts/live-sessions.js";

const ctx = { now: 1000, newId: () => "req-1" };

/** A hook event as SidebandReceiver normalises it (raw is the Claude Code stdin JSON). */
function hook(name: string, raw: Record<string, unknown> = {}): HookEvent {
  return {
    hook: name,
    toolName: raw.tool_name as string | undefined,
    notificationType: raw.notification_type as string | undefined,
    raw: { hook_event_name: name, session_id: "c1", transcript_path: "/t.jsonl", ...raw },
  };
}

function opened(signal: AttentionSignal) {
  if (signal.op !== "open" && signal.op !== "open_if_none") throw new Error(`expected open, got ${signal.op}`);
  return signal.item;
}

describe("extractFromClaudeHook", () => {
  it("opens an approval for a Bash PermissionRequest with the command", () => {
    const item = opened(
      extractFromClaudeHook(
        hook("PermissionRequest", { tool_name: "Bash", tool_input: { command: "rm -rf dist", description: "Clean the build" } }),
        ctx,
      ),
    );
    expect(item.channel).toBe("permission");
    expect(item.attention).toEqual({
      kind: "approval",
      text: "Allow Bash: rm -rf dist\nClean the build?",
      requestId: "req-1",
      createdAt: 1000,
      toolName: "Bash",
    });
  });

  it("names the file of an Edit approval", () => {
    const item = opened(extractFromClaudeHook(hook("PermissionRequest", { tool_name: "Edit", tool_input: { file_path: "/repo/a.ts", old_string: "x" } }), ctx));
    expect(item.attention.text).toBe("Allow Edit /repo/a.ts?");
  });

  it("turns AskUserQuestion into a question with its option labels", () => {
    const input = {
      questions: [
        {
          question: "Which database?",
          header: "DB",
          multiSelect: false,
          options: [
            { label: "Postgres", description: "server" },
            { label: "SQLite", description: "file" },
          ],
        },
      ],
    };
    for (const name of ["PreToolUse", "PermissionRequest"]) {
      const item = opened(extractFromClaudeHook(hook(name, { tool_name: "AskUserQuestion", tool_input: input }), ctx));
      expect(item.channel).toBe("choice");
      expect(item.attention).toMatchObject({ kind: "question", text: "DB: Which database?", options: ["Postgres", "SQLite"] });
    }
  });

  it("opens a question when the turn ends by asking something", () => {
    const item = opened(extractFromClaudeHook(hook("Stop", { last_assistant_message: "Done with the schema.\n\nShould I also migrate the seed data?" }), ctx));
    expect(item.channel).toBe("prompt");
    expect(item.attention.kind).toBe("question");
    expect(item.attention.text).toContain("Should I also migrate the seed data?");
  });

  it("clears on a Stop that does not ask anything, or that has no message", () => {
    expect(extractFromClaudeHook(hook("Stop", { last_assistant_message: "All tests pass." }), ctx)).toEqual({ op: "clear" });
    expect(extractFromClaudeHook(hook("Stop"), ctx)).toEqual({ op: "clear" });
  });

  it("only echoes a permission Notification when nothing richer is open", () => {
    const signal = extractFromClaudeHook(hook("Notification", { notification_type: "permission_prompt", message: "Claude needs your permission to use Bash" }), ctx);
    expect(signal.op).toBe("open_if_none");
    expect(opened(signal).attention.text).toBe("Claude needs your permission to use Bash");
  });

  it("ignores idle notifications and clears when the agent moves on", () => {
    expect(extractFromClaudeHook(hook("Notification", { notification_type: "idle_prompt", message: "waiting" }), ctx)).toEqual({ op: "none" });
    for (const name of ["UserPromptSubmit", "PostToolUse", "PostToolUseFailure", "SessionEnd"]) {
      expect(extractFromClaudeHook(hook(name), ctx)).toEqual({ op: "clear" });
    }
    expect(extractFromClaudeHook(hook("PreToolUse", { tool_name: "Read" }), ctx)).toEqual({ op: "clear" });
    expect(extractFromClaudeHook(hook("SubagentStart"), ctx)).toEqual({ op: "none" });
  });

  it("ignores an AskUserQuestion without a question", () => {
    expect(extractFromClaudeHook(hook("PreToolUse", { tool_name: "AskUserQuestion", tool_input: { questions: [] } }), ctx)).toEqual({ op: "none" });
  });
});

describe("text helpers", () => {
  it("detects a question only at the end", () => {
    expect(endsWithQuestion("Ready?")).toBe(true);
    expect(endsWithQuestion("Want me to continue? **")).toBe(true);
    expect(endsWithQuestion("Why? Because.\nDone.")).toBe(false);
    expect(endsWithQuestion("")).toBe(false);
  });

  it("keeps the tail of long text", () => {
    const long = `${"a".repeat(5000)} end?`;
    const capped = capAttentionText(long);
    expect(capped.length).toBe(LIVE_SESSION_LIMITS.text);
    expect(capped.startsWith("…")).toBe(true);
    expect(capped.endsWith("end?")).toBe(true);
  });

  it("describes unknown tools with capped JSON", () => {
    expect(describeToolRequest("mcp__x__y", { q: "z".repeat(1000) }).length).toBeLessThan(330);
    expect(describeToolRequest("Thing", null)).toBe("Allow Thing?");
  });

  it("caps options and rejects malformed question input", () => {
    const options = Array.from({ length: 20 }, (_, i) => ({ label: `o${i}` }));
    expect(questionFromToolInput({ questions: [{ question: "q?", options }] })?.options).toHaveLength(LIVE_SESSION_LIMITS.options);
    expect(questionFromToolInput("nope")).toBeNull();
    expect(questionFromToolInput({ questions: [{ header: "x" }] })).toBeNull();
  });
});

describe("extractFromScreen (per driver screens)", () => {
  it("codex: approval text is the dialog at the bottom", () => {
    const screen = ["", "• Running tests", "", "Allow command?", "  $ npm test", "", "  y Yes    a Always    n No (esc)", ""];
    const item = opened(extractFromScreen("waiting_permission", screen, ctx));
    expect(item.attention.kind).toBe("approval");
    expect(item.attention.text).toContain("Allow command?");
    expect(item.attention.text).toContain("$ npm test");
  });

  it("gemini: box drawing is stripped from a permission dialog", () => {
    const screen = ["╭──────────────╮", "│ Allow execution of: 'ls -la'? │", "│ ● 1. Allow once │", "╰──────────────╯"];
    const item = opened(extractFromScreen("waiting_permission", screen, ctx));
    expect(item.attention.text).toBe("Allow execution of: 'ls -la'?\n● 1. Allow once");
  });

  it("opencode / copilot: a question near the prompt opens a question", () => {
    const screen = ["I updated the config.", "Do you want me to push the branch?", "", "> "];
    const item = opened(extractFromScreen("waiting_input", screen, ctx));
    expect(item.channel).toBe("prompt");
    expect(item.attention.text).toContain("Do you want me to push the branch?");
  });

  it("waiting for input without a question, or running, clears", () => {
    expect(extractFromScreen("waiting_input", ["Done.", "> "], ctx)).toEqual({ op: "clear" });
    expect(extractFromScreen("running", [], ctx)).toEqual({ op: "clear" });
    expect(extractFromScreen("waiting_permission", [], ctx).op).toBe("open_if_none");
  });
});

describe("argsJson", () => {
  it("serialises the arguments", () => {
    expect(argsJson({ a: 1 })).toBe('{"a":1}');
  });

  it("is empty without arguments or when they do not serialise", () => {
    expect(argsJson({})).toBe("");
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(argsJson(circular)).toBe("");
  });
});

describe("optionLabels", () => {
  it("reads string and { label } options, skipping blanks", () => {
    expect(optionLabels(["A", { label: " B " }, "", { other: 1 }, 3])).toEqual(["A", "B"]);
  });

  it("caps the count and is empty for a non-array", () => {
    const many = Array.from({ length: LIVE_SESSION_LIMITS.options + 3 }, (_, i) => `opt ${i}`);
    expect(optionLabels(many)).toHaveLength(LIVE_SESSION_LIMITS.options);
    expect(optionLabels(undefined)).toEqual([]);
  });
});

describe("lastQuestionIndex", () => {
  it("finds the last line ending with a question", () => {
    expect(lastQuestionIndex(["Why?", "no", "Really?", "done"])).toBe(2);
  });

  it("is -1 without a question or lines", () => {
    expect(lastQuestionIndex(["a", "b"])).toBe(-1);
    expect(lastQuestionIndex([])).toBe(-1);
  });
});
