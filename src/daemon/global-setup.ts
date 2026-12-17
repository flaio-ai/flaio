// ---------------------------------------------------------------------------
// `flaio setup --global` / `flaio setup --uninstall`.
//
// Makes every Claude Code session on this machine visible to Flaio (observed
// sessions) by installing ONE Flaio entry per hook event in the user's Claude
// settings, registering the user-scope flaio MCP server, and installing the
// daemon as a launchd (macOS) or systemd (Linux) user service.
//
// The settings merge is reversible and idempotent:
//   - every Flaio hook already there is removed first: the legacy
//     ~/.config/code-relay/hooks/relay-hook.sh, relay-hook.sh with and without
//     an event argument (duplicates included), and the old global
//     `npx tsx …/hooks/{hook,post-tool-hook,notification-hook}.ts` hooks, which
//     ran synchronously in every session;
//   - then the wanted entries are added. Running it twice changes nothing.
//   - Hooks that are not Flaio's are never touched.
// A timestamped backup is written before any change. The plan is computed
// first so the CLI can show it and ask before writing.
//
// Paths follow CLAUDE_CONFIG_DIR like Claude Code does: settings in
// <dir>/settings.json, the user MCP config in <dir>/.claude.json (without it:
// ~/.claude/settings.json and ~/.claude.json). The MCP config is only changed
// through the `claude mcp` CLI (that file also holds Claude's account state).
// ---------------------------------------------------------------------------

import type { ClaudeSettings } from "./global-setup-io.js";
import { commandOf, isRecord, sameJson, summarize, withoutFlaioHooks, type HookCommandFilter, type SettingsPlan } from "./hook-removal.js";
import { isFlaioHookCommand, isLegacyFlaioHookCommand } from "./flaio-hook-commands.js";

export {
  allHookCommands,
  eventChanges,
  planGlobalUninstall,
  planLegacyHookCleanup,
  splitHookEntries,
  splitHookEntry,
  type HookCommandFilter,
  type SettingsPlan,
} from "./hook-removal.js";

export {
  backupFile,
  backupPath,
  claudePaths,
  currentFlaioCommand,
  isUserMcpRegistered,
  MCP_SERVER_NAME,
  readSettingsFile,
  registerUserMcp,
  unregisterUserMcp,
  writeSettingsFile,
} from "./global-setup-io.js";
export type { ClaudePaths, ClaudeSettings, CommandResult, FlaioCommand, RunCommand } from "./global-setup-io.js";

/** Hook events handled by relay-hook.sh alone (observational, sync, short timeout). */
export const OBSERVED_HOOK_EVENTS = [
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionDenied",
  "Notification",
  "SubagentStart",
  "SubagentStop",
  "TaskCompleted",
  "PreCompact",
  "SessionEnd",
  "StopFailure",
] as const;

/** Events whose entries take a matcher (tool events). The others fire on every occurrence. */
const MATCHER_EVENTS = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "PermissionDenied"]);

/** Claude Code hook timeouts are in SECONDS. */
export const HOOK_TIMEOUTS = {
  observe: 5,
  sessionStart: 5,
  permission: 600,
  notification: 10,
  awaitReply: 3600,
} as const;


export interface HookCommand {
  type: "command";
  command: string;
  timeout?: number;
  async?: boolean;
  asyncRewake?: boolean;
}

export interface HookEntry {
  matcher?: string;
  hooks: HookCommand[];
}


export interface SetupScripts {
  hookPath: string;
  rpcPath: string;
  /** Node binary that runs relay-hook-rpc.mjs. */
  nodePath: string;
}

// ---- Recognising Flaio's hooks: see flaio-hook-commands.ts ------------------------------------

export { isFlaioHookCommand, isLegacyFlaioHookCommand, legacyNpxHookScript, FLAIO_PACKAGE_NAMES } from "./flaio-hook-commands.js";

/**
 * True when `flaio setup --global` hooks are in these settings. The marker is
 * the Stop `await-reply` helper, which only global setup writes (the app's own
 * hooks also run the permission helper, so that one can't tell them apart).
 */
export function hasGlobalSetup(settings: ClaudeSettings): boolean {
  const hooks = settings.hooks;
  if (!isRecord(hooks)) return false;
  const entries = hooks.Stop;
  if (!Array.isArray(entries)) return false;
  return entries.some(
    (e) => isRecord(e) && Array.isArray(e.hooks) && e.hooks.some((h) => /relay-hook-rpc\.mjs["']?\s+await-reply/.test(commandOf(h) ?? "")),
  );
}

// ---- The wanted entries ---------------------------------------------------------------------

/** A path as one shell word: bare when it is plain, double-quoted (with escapes) otherwise. */
export function quote(p: string): string {
  return /^[A-Za-z0-9_./~+-]+$/.test(p) ? p : `"${p.replace(/(["\\$`])/g, "\\$1")}"`;
}

function entry(event: string, hooks: HookCommand[]): HookEntry {
  return MATCHER_EVENTS.has(event) ? { matcher: "", hooks } : { hooks };
}

/** One Flaio entry per event (spike: "Proposed hook script change"). */
export function desiredHooks(scripts: SetupScripts): Record<string, HookEntry[]> {
  const sh = (event: string, timeout: number): HookCommand => ({
    type: "command",
    command: `${quote(scripts.hookPath)} ${event}`,
    timeout,
  });
  const rpc = (mode: string, timeout: number, extra: Partial<HookCommand> = {}): HookCommand => ({
    type: "command",
    command: `${quote(scripts.nodePath)} ${quote(scripts.rpcPath)} ${mode}`,
    timeout,
    ...extra,
  });
  const observed = OBSERVED_HOOK_EVENTS.map((event): [string, HookEntry[]] => [
    event,
    [entry(event, [sh(event, HOOK_TIMEOUTS.observe)])],
  ]);
  return {
    ...Object.fromEntries(observed),
    Notification: [
      entry("Notification", [
        sh("Notification", HOOK_TIMEOUTS.observe),
        rpc("notification", HOOK_TIMEOUTS.notification, { async: true }),
      ]),
    ],
    SessionStart: [
      entry("SessionStart", [sh("SessionStart", HOOK_TIMEOUTS.observe), rpc("session-start", HOOK_TIMEOUTS.sessionStart)]),
    ],
    PermissionRequest: [
      entry("PermissionRequest", [sh("PermissionRequest", HOOK_TIMEOUTS.observe), rpc("permission", HOOK_TIMEOUTS.permission)]),
    ],
    Stop: [
      entry("Stop", [
        sh("Stop", HOOK_TIMEOUTS.observe),
        rpc("await-reply", HOOK_TIMEOUTS.awaitReply, { async: true, asyncRewake: true }),
      ]),
    ],
  };
}

// ---- Planning: hook removal lives in hook-removal.ts -------------------------------------------

/**
 * What `flaio setup --global` will do to these settings. `isLegacy` adds the
 * legacy hooks found on disk (hooks/legacy-hook-lookup.ts), like the TUI start.
 */
export function planGlobalSetup(
  settings: ClaudeSettings,
  scripts: SetupScripts,
  isLegacy: HookCommandFilter = isLegacyFlaioHookCommand,
): SettingsPlan {
  const { next: cleaned, removed } = withoutFlaioHooks(settings, (c) => isFlaioHookCommand(c) || isLegacy(c));
  const wanted = desiredHooks(scripts);
  const hooks: Record<string, unknown> = isRecord(cleaned.hooks) ? cleaned.hooks : {};
  const added = Object.entries(wanted).map(([event, entries]): [string, unknown[]] => {
    const current = hooks[event];
    return [event, [...(Array.isArray(current) ? current : []), ...entries]];
  });
  const next: ClaudeSettings = { ...cleaned, hooks: { ...hooks, ...Object.fromEntries(added) } };
  if (sameJson(settings, next)) return { next: settings, changes: [] };
  const changes = summarize(removed, wanted);
  // Same hooks in another order or with other options (timeouts): still a change.
  return { next, changes: changes.length > 0 ? changes : ["update Flaio hook options"] };
}

