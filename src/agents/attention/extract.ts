// ---------------------------------------------------------------------------
// Attention extraction: what a session needs from a person, read from the
// agent's sideband hooks (Claude Code) or from its screen (other drivers).
//
// Pure functions. Each one turns one observation (a hook event, a status
// change with the screen text) into a signal for the AttentionTracker:
// open an item, clear the open set, or leave it alone.
//
// Everything extracted here is agent-written and leaves the machine (to the
// relay, then to teammates' browsers): text is trimmed and capped, never
// trusted, and the relay sanitises it again.
// ---------------------------------------------------------------------------

import { LIVE_SESSION_LIMITS, type SessionAttention } from "../../contracts/live-sessions.js";
import type { AgentStatus } from "../drivers/base-driver.js";
import type { HookEvent } from "../sideband/status-resolver.js";

/**
 * How an open item is answered in the agent's terminal:
 * permission: a tool approval dialog (allow / deny, deny may carry a reason);
 * choice: a select dialog with fixed options (AskUserQuestion), Esc declines;
 * prompt: the agent finished its turn with a question; the answer is typed at its prompt.
 */
export type AttentionChannel = "permission" | "choice" | "prompt";

export interface OpenAttention {
  attention: SessionAttention;
  channel: AttentionChannel;
}

export type AttentionSignal =
  | { op: "open"; item: OpenAttention }
  /** Open only when nothing of the same kind is open (a Notification echoing a PermissionRequest). */
  | { op: "open_if_none"; item: OpenAttention }
  | { op: "clear" }
  | { op: "none" };

export interface ExtractContext {
  /** epoch ms */
  now: number;
  /** A new unique request id. */
  newId: () => string;
}

const NONE: AttentionSignal = { op: "none" };
const CLEAR: AttentionSignal = { op: "clear" };

/** Claude Code's question tool: its input carries the question and the options. */
export const ASK_USER_QUESTION_TOOL = "AskUserQuestion";

// ---- Text helpers ------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/**
 * Text cut to the attention limit. A question sits at the end of a long
 * message, so the tail is kept and the cut is marked with an ellipsis.
 */
export function capAttentionText(text: string): string {
  const trimmed = text.trim();
  const max = LIVE_SESSION_LIMITS.text;
  return trimmed.length <= max ? trimmed : `…${trimmed.slice(trimmed.length - (max - 1))}`;
}

function capped(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * True when the agent's message ends by asking something: the last non-empty
 * line ends with a question mark (markdown emphasis and closing brackets
 * after it are ignored). A message that only mentions a question earlier
 * does not count, so a finished turn is not reported as a question.
 */
export function endsWithQuestion(text: string): boolean {
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  const last = lines[lines.length - 1];
  if (!last) return false;
  return /\?[\s*_`)\]"'”’]*$/.test(last);
}

/** JSON of the arguments, or "" when there are none or they do not serialise. */
export function argsJson(args: Record<string, unknown>): string {
  if (Object.keys(args).length === 0) return "";
  try {
    return JSON.stringify(args);
  } catch {
    return "";
  }
}

/** The tool name followed by its arguments (capped), or the name alone without arguments. */
function describeToolArgs(toolName: string, args: Record<string, unknown>): string {
  const json = argsJson(args);
  return json ? `${toolName} ${capped(json, 300)}` : toolName;
}

/** One line describing what a tool wants to do, for an approval item. */
export function describeToolRequest(toolName: string, input: unknown): string {
  const args = isRecord(input) ? input : {};
  const command = str(args.command);
  const filePath = str(args.file_path) ?? str(args.notebook_path) ?? str(args.path);
  const url = str(args.url);
  const description = str(args.description);
  const what = command
    ? `${toolName}: ${command}`
    : filePath
      ? `${toolName} ${filePath}`
      : url
        ? `${toolName} ${url}`
        : describeToolArgs(toolName, args);
  const line = description && command ? `${what}\n${description}` : what;
  return capAttentionText(`Allow ${line}?`);
}

/** Option labels of an AskUserQuestion question (strings or `{ label }`), capped in length and count. */
export function optionLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((opt: unknown) => (isRecord(opt) ? str(opt.label) : str(opt)))
    .filter((label): label is string => label !== undefined)
    .map((label) => capped(label, LIVE_SESSION_LIMITS.option))
    .slice(0, LIVE_SESSION_LIMITS.options);
}

/** The first question of an AskUserQuestion input, or null when it has none. */
export function questionFromToolInput(input: unknown): { text: string; options: string[] } | null {
  if (!isRecord(input) || !Array.isArray(input.questions)) return null;
  const first: unknown = input.questions[0];
  if (!isRecord(first)) return null;
  const question = str(first.question);
  if (!question) return null;
  const header = str(first.header);
  const options = optionLabels(first.options);
  const text = header && header !== question ? `${header}: ${question}` : question;
  return { text: capAttentionText(text), options };
}

function toolInputOf(event: HookEvent): unknown {
  return event.raw?.tool_input ?? event.raw?.toolInput;
}

function questionItem(text: string, options: string[], channel: AttentionChannel, ctx: ExtractContext): OpenAttention {
  const attention: SessionAttention = {
    kind: "question",
    text,
    requestId: ctx.newId(),
    createdAt: ctx.now,
    ...(options.length > 0 ? { options } : {}),
  };
  return { attention, channel };
}

function approvalItem(text: string, toolName: string | undefined, ctx: ExtractContext): OpenAttention {
  const attention: SessionAttention = {
    kind: "approval",
    text,
    requestId: ctx.newId(),
    createdAt: ctx.now,
    ...(toolName ? { toolName: capped(toolName, LIVE_SESSION_LIMITS.toolName) } : {}),
  };
  return { attention, channel: "permission" };
}

function askUserQuestionSignal(event: HookEvent, ctx: ExtractContext): AttentionSignal {
  const q = questionFromToolInput(toolInputOf(event));
  if (!q) return NONE;
  return { op: "open", item: questionItem(q.text, q.options, "choice", ctx) };
}

// ---- Claude Code hooks -----------------------------------------------------------

/**
 * Signal for one Claude Code hook event. Payload fields used (Claude Code
 * hook input, snake_case): tool_name, tool_input (PreToolUse,
 * PermissionRequest), message and notification_type (Notification),
 * last_assistant_message (Stop).
 */
export function extractFromClaudeHook(event: HookEvent, ctx: ExtractContext): AttentionSignal {
  switch (event.hook) {
    case "PreToolUse":
      // The question tool opens its own dialog; any other tool means the agent moved on.
      return event.toolName === ASK_USER_QUESTION_TOOL ? askUserQuestionSignal(event, ctx) : CLEAR;

    case "PermissionRequest": {
      if (event.toolName === ASK_USER_QUESTION_TOOL) return askUserQuestionSignal(event, ctx);
      const toolName = event.toolName ?? "a tool";
      return { op: "open", item: approvalItem(describeToolRequest(toolName, toolInputOf(event)), event.toolName, ctx) };
    }

    case "Notification": {
      const message = str(event.raw?.message);
      if (event.notificationType === "permission_prompt") {
        // Usually follows PermissionRequest, which already opened a richer item.
        return { op: "open_if_none", item: approvalItem(capAttentionText(message ?? "Permission needed"), undefined, ctx) };
      }
      if (event.notificationType === "elicitation_dialog" && message) {
        return { op: "open_if_none", item: questionItem(capAttentionText(message), [], "prompt", ctx) };
      }
      // idle_prompt and others: Stop already decided whether the turn ended on a question.
      return NONE;
    }

    case "Stop": {
      const last = str(event.raw?.last_assistant_message);
      if (last && endsWithQuestion(last)) {
        return { op: "open", item: questionItem(capAttentionText(last), [], "prompt", ctx) };
      }
      return CLEAR;
    }

    case "UserPromptSubmit":
    case "PostToolUse":
    case "PostToolUseFailure":
    case "PreCompact":
    case "SessionEnd":
      return CLEAR;

    default:
      return NONE;
  }
}

// ---- Screen (drivers without attention hooks) -------------------------------------

/** Box drawing, prompt markers and other decoration stripped from a screen line. */
function cleanScreenLine(line: string): string {
  return line.replace(/[│┃|╭╮╰╯─━┌┐└┘├┤]/g, " ").replace(/\s+/g, " ").trim();
}

/** Non-empty, cleaned lines at the bottom of the screen. */
function screenTail(lines: readonly string[], count: number): string[] {
  return lines.map(cleanScreenLine).filter((l) => l !== "").slice(-count);
}

/** Index of the last line that ends with a question, or -1. */
export function lastQuestionIndex(lines: readonly string[]): number {
  return lines.reduce((found, line, index) => (endsWithQuestion(line) ? index : found), -1);
}

/** Lines of the screen shown for an approval: the dialog at the bottom. */
const APPROVAL_SCREEN_LINES = 12;
/** Lines searched for a question at the end of the agent's turn. */
const QUESTION_SCREEN_LINES = 15;

/**
 * Signal from a status change of a driver whose hooks do not describe
 * prompts (Codex, Gemini, Copilot, OpenCode, and Claude before its hooks
 * report). waiting_permission opens an approval with the dialog text;
 * waiting_input opens a question when a line near the bottom ends with "?";
 * anything else clears.
 */
export function extractFromScreen(
  status: AgentStatus,
  lines: readonly string[],
  ctx: ExtractContext,
): AttentionSignal {
  if (status === "waiting_permission") {
    const tail = screenTail(lines, APPROVAL_SCREEN_LINES);
    const text = tail.length > 0 ? tail.join("\n") : "Permission needed";
    return { op: "open_if_none", item: approvalItem(capAttentionText(text), undefined, ctx) };
  }
  if (status === "waiting_input") {
    const tail = screenTail(lines, QUESTION_SCREEN_LINES);
    const i = lastQuestionIndex(tail);
    if (i >= 0) {
      const text = tail.slice(Math.max(0, i - 2), i + 1).join("\n");
      return { op: "open_if_none", item: questionItem(capAttentionText(text), [], "prompt", ctx) };
    }
    return CLEAR;
  }
  if (status === "running" || status === "starting" || status === "exited" || status === "idle") return CLEAR;
  return NONE;
}
