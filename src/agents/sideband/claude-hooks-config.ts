// ---------------------------------------------------------------------------
// The hook entries the Flaio app merges into ~/.claude/settings.json when
// `flaio setup --global` is not in place (and `flaio setup-hooks`, and the
// agents settings screen).
//
// Every event runs relay-hook.sh (status detection for Flaio tabs). With the
// helper given, PermissionRequest and Notification also run
// relay-hook-rpc.mjs by absolute node and script paths: it sends a Flaio tab's
// permission requests and notifications to the app's hooks.sock (Slack and web
// approvals), which the old `npx tsx …/hooks/*.ts` hooks used to do.
// ---------------------------------------------------------------------------

import { quote } from "../../daemon/global-setup.js";

/** All Claude Code hook event names we want to intercept. */
const CLAUDE_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "PostToolUseFailure",
  "Notification",
  "SubagentStart",
  "SubagentStop",
  "Stop",
  "TaskCompleted",
  "PreCompact",
  "SessionEnd",
] as const;

/** Events that don't support matchers: they fire on every occurrence. */
const NO_MATCHER_EVENTS: ReadonlySet<string> = new Set(["UserPromptSubmit", "Stop", "TaskCompleted"]);

/** Claude Code hook timeouts are in SECONDS. */
const RPC_TIMEOUTS = { permission: 600, notification: 10 } as const;

/** The node helper for events that talk to the Flaio app, run by absolute paths (never through npx or PATH). */
export interface RpcHelper {
  rpcPath: string;
  nodePath: string;
}

interface HookCommandConfig {
  type: "command";
  command: string;
  timeout?: number;
  async?: boolean;
}

function rpcCommand(rpc: RpcHelper, mode: string): string {
  return `${quote(rpc.nodePath)} ${quote(rpc.rpcPath)} ${mode}`;
}

function rpcHooksFor(event: string, rpc: RpcHelper | undefined): HookCommandConfig[] {
  if (rpc === undefined) return [];
  if (event === "PermissionRequest") {
    return [{ type: "command", command: rpcCommand(rpc, "permission"), timeout: RPC_TIMEOUTS.permission }];
  }
  if (event === "Notification") {
    return [{ type: "command", command: rpcCommand(rpc, "notification"), timeout: RPC_TIMEOUTS.notification, async: true }];
  }
  return [];
}

function eventEntry(event: string, hookPath: string, rpc: RpcHelper | undefined): Record<string, unknown> {
  const hooks: HookCommandConfig[] = [{ type: "command", command: `${quote(hookPath)} ${event}` }, ...rpcHooksFor(event, rpc)];
  return NO_MATCHER_EVENTS.has(event) ? { hooks } : { hooks, matcher: "" };
}

/**
 * Returns the hooks configuration object to merge into ~/.claude/settings.json.
 * Claude Code hook format:
 *   { "PreToolUse": [{ "matcher": "", "hooks": [{ "type": "command", "command": "..." }] }] }
 * matcher is a regex string — "" or omitted matches all occurrences.
 */
export function getClaudeHooksConfig(hookPath: string, rpc?: RpcHelper): Record<string, unknown> {
  const hooks = Object.fromEntries(CLAUDE_HOOK_EVENTS.map((event) => [event, [eventEntry(event, hookPath, rpc)]]));
  return { hooks };
}
