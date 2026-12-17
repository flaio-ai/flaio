// Claude Code hooks for this process at startup.
//
// First, Flaio's legacy `npx tsx …/hooks/*.ts` entries are removed from the
// user's Claude settings (only those; never the user's hooks). Then: the
// sideband hooks plus the permission and notification helper, unless
// `flaio setup --global` already installed one Flaio entry per event, where
// re-adding them would duplicate every hook.
//
// A settings file that does not parse is never rewritten: the step is skipped
// and the reason is shown in the status bar.

import path from "node:path";
import os from "node:os";
import { removeLegacyHooks } from "../hooks/install.js";
import { claudePaths, hasGlobalSetup, readSettingsFile } from "../daemon/global-setup.js";
import {
  installHookScripts,
  getClaudeHooksConfig,
  getClaudeStatusLineConfig,
  mergeSettingsFile,
} from "../agents/sideband/hook-scripts.js";
import { makeDebugLog } from "../connectors/debug.js";
import { showNotice } from "./notice-store.js";

const debugLog = makeDebugLog("hooks");
const SETTINGS_NOTICE_MS = 15_000;

/** True when `flaio setup --global` hooks are in the user's Claude settings; false when they are not or cannot be read. */
export function isGlobalSetupInstalled(): Promise<boolean> {
  return Promise.resolve()
    .then(() => readSettingsFile(claudePaths().settingsPath))
    .then(hasGlobalSetup)
    .catch(() => false);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function homeSettingsPath(): string {
  return path.join(os.homedir(), ".claude", "settings.json");
}

/** Drop the legacy `npx tsx` hooks from one settings file. Never rejects; a refusal (unparseable file) is shown. */
function cleanupLegacyHooksIn(settingsPath: string): Promise<void> {
  return removeLegacyHooks(settingsPath)
    .then(({ removed }) => {
      if (removed.length > 0) debugLog(`hooks: removed ${removed.length} legacy npx hook(s) from ${settingsPath}`);
    })
    .catch((err: unknown) => {
      debugLog(`hooks: legacy hook cleanup skipped: ${errorText(err)}`);
      showNotice(errorText(err), SETTINGS_NOTICE_MS);
    });
}

/**
 * Drop the legacy hooks where the old installer wrote them (~/.claude) and
 * where Claude reads its settings (CLAUDE_CONFIG_DIR), one file at a time.
 */
export function cleanupLegacyHooks(): Promise<void> {
  return Promise.resolve()
    .then(() => [...new Set([homeSettingsPath(), claudePaths().settingsPath])])
    .catch(() => [homeSettingsPath()])
    .then((paths) => paths.reduce<Promise<void>>((done, p) => done.then(() => cleanupLegacyHooksIn(p)), Promise.resolve()));
}

/** Sideband hooks for all Claude Code events (status detection), the permission/notification helper and the status line. */
function installSidebandSettings(): Promise<void> {
  return installHookScripts()
    .then(({ hookPath, statusLinePath, rpcPath }) => {
      const claudeSettingsPath = homeSettingsPath();
      const hooks = getClaudeHooksConfig(hookPath, { rpcPath, nodePath: process.execPath });
      return mergeSettingsFile(claudeSettingsPath, { ...hooks, ...getClaudeStatusLineConfig(statusLinePath) });
    })
    .then(() => undefined)
    .catch((err: unknown) => {
      // Sideband hooks are optional (PTY polling is the fallback); a refused merge is shown.
      debugLog(`hooks: sideband settings not merged: ${errorText(err)}`);
      showNotice(errorText(err), SETTINGS_NOTICE_MS);
    });
}

/** Keep the hook scripts current; with global setup the settings entries are setup's. */
function refreshHookScripts(): Promise<void> {
  return installHookScripts()
    .then(() => undefined)
    .catch(() => {});
}

/** Removes the legacy hooks, then installs or refreshes the hooks this process relies on. */
export async function installClaudeHooks(): Promise<void> {
  await cleanupLegacyHooks();
  const globalSetup = await isGlobalSetupInstalled();
  return globalSetup ? refreshHookScripts() : installSidebandSettings();
}
