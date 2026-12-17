// Claude Code hooks for this process at startup: the per-app hooks, unless
// `flaio setup --global` already installed one Flaio entry per event (and
// removed these per-app hooks), where re-adding them would duplicate every hook.

import path from "node:path";
import os from "node:os";
import { installHooks } from "../hooks/install.js";
import { claudePaths, hasGlobalSetup, readSettingsFile } from "../daemon/global-setup.js";
import {
  installHookScripts,
  getClaudeHooksConfig,
  getClaudeStatusLineConfig,
  mergeSettingsFile,
} from "../agents/sideband/hook-scripts.js";

/** True when `flaio setup --global` hooks are in the user's Claude settings; false when they are not or cannot be read. */
export function isGlobalSetupInstalled(): Promise<boolean> {
  return Promise.resolve()
    .then(() => readSettingsFile(claudePaths().settingsPath))
    .then(hasGlobalSetup)
    .catch(() => false);
}

/** Sideband hooks for all Claude Code events (status detection) and the status line, merged into the user's settings. */
function installSidebandSettings(): Promise<void> {
  return installHookScripts()
    .then(({ hookPath, statusLinePath }) => {
      const claudeSettingsPath = path.join(os.homedir(), ".claude", "settings.json");
      return mergeSettingsFile(claudeSettingsPath, { ...getClaudeHooksConfig(hookPath), ...getClaudeStatusLineConfig(statusLinePath) });
    })
    .then(() => undefined)
    .catch(() => {
      // Best effort — sideband hooks are optional, PTY polling is the fallback
    });
}

/** IPC hooks (PermissionRequest, PostToolUse, Notification), then the sideband hooks. */
function installAppHooks(): Promise<void> {
  installHooks({ silent: true });
  return installSidebandSettings();
}

/** Keep the hook scripts current; with global setup the settings entries are setup's. */
function refreshHookScripts(): Promise<void> {
  return installHookScripts()
    .then(() => undefined)
    .catch(() => {});
}

/** Installs or refreshes the hooks this process relies on, per whether global setup is in place. */
export async function installClaudeHooks(): Promise<void> {
  const globalSetup = await isGlobalSetupInstalled();
  return globalSetup ? refreshHookScripts() : installAppHooks();
}
