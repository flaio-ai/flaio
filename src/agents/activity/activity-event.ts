import type { HookEvent } from "../sideband/status-resolver.js";
import { displayLine } from "../../contracts/display-text.js";

export type ActivityEvent =
  | { kind: "start"; agentId: string; agentType: string | null }
  | { kind: "stop"; agentId: string; agentType: string | null }
  | { kind: "fail"; agentId: string; agentType: string | null }
  | { kind: "blocked"; agentId: string; agentType: string | null }
  | {
      kind: "tool_start";
      agentId: string;
      agentType: string | null;
      tool: string;
      toolUseId: string | null;
      input: Readonly<Record<string, unknown>>;
    }
  | { kind: "tool_end"; agentId: string; agentType: string | null; toolUseId: string | null; failed: boolean };

const HARNESS_TOOLS = new Set(["SubagentHandback"]);

const nonEmptyString = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value : null);

const AGENT_LABEL_MAX = 80;

const displayLabel = (value: unknown): string | null => displayLine(value, AGENT_LABEL_MAX) ?? null;

const recordOf = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

export const toActivityEvent = (event: HookEvent): ActivityEvent | null => {
  const raw = event.raw ?? {};
  const agentId = nonEmptyString(raw.agent_id);
  if (!agentId) return null;
  const agentType = displayLabel(raw.agent_type);
  const toolUseId = nonEmptyString(raw.tool_use_id);
  const tool = displayLabel(event.toolName ?? raw.tool_name);
  if (tool && HARNESS_TOOLS.has(tool)) return null;

  switch (event.hook) {
    case "SubagentStart":
      return { kind: "start", agentId, agentType };
    case "SubagentStop":
      return { kind: "stop", agentId, agentType };
    case "StopFailure":
      return { kind: "fail", agentId, agentType };
    case "PermissionRequest":
      return { kind: "blocked", agentId, agentType };
    case "PreToolUse":
      return tool ? { kind: "tool_start", agentId, agentType, tool, toolUseId, input: recordOf(raw.tool_input) } : null;
    case "PostToolUse":
      return { kind: "tool_end", agentId, agentType, toolUseId, failed: false };
    case "PostToolUseFailure":
      return { kind: "tool_end", agentId, agentType, toolUseId, failed: true };
    default:
      return null;
  }
};
