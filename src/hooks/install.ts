#!/usr/bin/env node

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const settingsPath = resolve(
  process.env.HOME ?? "~",
  ".claude",
  "settings.json",
);

const HOOKS = [
  {
    event: "PermissionRequest",
    script: resolve(__dirname, "hook.ts"),
    marker: "hooks/hook.ts",
    // Claude Code hook timeouts are in SECONDS. 600 is its own default for
    // command hooks; hook.ts gives up after 300 s and falls back to the dialog.
    timeout: 600,
    matcher: "",
  },
  {
    event: "PostToolUse",
    script: resolve(__dirname, "post-tool-hook.ts"),
    marker: "hooks/post-tool-hook.ts",
    timeout: 10,
    matcher: "",
  },
  {
    event: "Notification",
    script: resolve(__dirname, "notification-hook.ts"),
    marker: "hooks/notification-hook.ts",
    timeout: 10,
    matcher: "",
  },
];

// Markers for legacy hooks that should be replaced
const LEGACY_MARKERS = ["src/hook.js", "src/stop-hook.js", "src/post-tool-hook.js", "hooks/stop-hook.ts"];

function readSettings(): Record<string, any> {
  if (!existsSync(settingsPath)) return {};
  try {
    return JSON.parse(readFileSync(settingsPath, "utf-8"));
  } catch {
    return {};
  }
}

function writeSettings(settings: Record<string, any>): void {
  const dir = dirname(settingsPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(
    settingsPath,
    JSON.stringify(settings, null, 2) + "\n",
    "utf-8",
  );
}

function removeLegacyHooks(settings: Record<string, any>): number {
  if (!settings.hooks) return 0;
  let removed = 0;

  for (const event of Object.keys(settings.hooks)) {
    const before = settings.hooks[event].length;
    settings.hooks[event] = settings.hooks[event].filter(
      (entry: any) =>
        !(
          entry.hooks &&
          entry.hooks.some((h: any) =>
            LEGACY_MARKERS.some((m) => h.command && h.command.includes(m)),
          )
        ),
    );
    removed += before - settings.hooks[event].length;

    if (settings.hooks[event].length === 0) delete settings.hooks[event];
  }

  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  return removed;
}

export interface InstallOptions {
  silent?: boolean;
}

type HookSpec = (typeof HOOKS)[number];

/** One hook command in a settings entry, as read from the user's JSON. */
interface SettingsHook {
  command?: string;
  timeout?: number;
  [key: string]: unknown;
}

/** One entry of an event's hook list, as read from the user's JSON. */
interface SettingsEntry {
  hooks?: SettingsHook[];
  [key: string]: unknown;
}

function isOurHookCommand(h: SettingsHook, hook: HookSpec): boolean {
  return Boolean(h.command && h.command.includes(hook.marker));
}

function hasOurHook(entries: SettingsEntry[], hook: HookSpec): boolean {
  return entries.some((entry) => entry.hooks && entry.hooks.some((h) => isOurHookCommand(h, hook)));
}

/** Older releases wrote these timeouts in milliseconds (310000 s is about 86 hours). */
function needsTimeoutRepair(h: SettingsHook, hook: HookSpec): boolean {
  return isOurHookCommand(h, hook) && h.timeout !== hook.timeout;
}

function repairEntryTimeouts(entry: SettingsEntry, hook: HookSpec): { entry: SettingsEntry; repaired: number } {
  const hooks = [...(entry.hooks ?? [])];
  const repaired = hooks.filter((h) => needsTimeoutRepair(h, hook)).length;
  if (repaired === 0) return { entry, repaired };
  const fixed = hooks.map((h) => (needsTimeoutRepair(h, hook) ? { ...h, timeout: hook.timeout } : h));
  return { entry: { ...entry, hooks: fixed }, repaired };
}

function newHookEntry(hook: HookSpec): SettingsEntry {
  return {
    matcher: hook.matcher,
    hooks: [
      {
        type: "command",
        command: `npx tsx ${hook.script}`,
        timeout: hook.timeout,
      },
    ],
  };
}

interface InstallProgress {
  hooks: Record<string, SettingsEntry[]>;
  installed: number;
  repaired: number;
  lines: string[];
}

/** Add one hook, or repair the timeouts of the copy already there. */
function installHook(progress: InstallProgress, hook: HookSpec): InstallProgress {
  const entries = progress.hooks[hook.event] || [];
  if (hasOurHook(entries, hook)) {
    const repairs = entries.map((entry) => repairEntryTimeouts(entry, hook));
    return {
      ...progress,
      hooks: { ...progress.hooks, [hook.event]: repairs.map((r) => r.entry) },
      repaired: progress.repaired + repairs.reduce((sum, r) => sum + r.repaired, 0),
      lines: [...progress.lines, `  ${hook.event} hook already installed, skipping.`],
    };
  }
  return {
    ...progress,
    hooks: { ...progress.hooks, [hook.event]: [...entries, newHookEntry(hook)] },
    installed: progress.installed + 1,
    lines: [...progress.lines, `  ${hook.event} hook installed -> ${hook.script}`],
  };
}

/** A falsy `hooks` value counts as none: it is dropped (and added back last, like a fresh one). */
function withoutEmptyHooksKey<T extends { hooks?: unknown }>(settings: T): T | Omit<T, "hooks"> {
  if (settings.hooks) return settings;
  const { hooks: _hooks, ...rest } = settings;
  return rest;
}

export function installHooks(opts?: InstallOptions): void {
  const silent = opts?.silent ?? false;
  const log = silent ? () => {} : console.log.bind(console);

  const settings = withoutEmptyHooksKey(readSettings());

  // Remove legacy hooks that bypass IPC (drops the hooks object when it ends up empty).
  const legacyRemoved = removeLegacyHooks(settings);
  if (legacyRemoved > 0) log(`  Removed ${legacyRemoved} legacy hook(s).`);
  const base = settings.hooks ? settings : { ...settings, hooks: {} };

  const progress = HOOKS.reduce(installHook, { hooks: base.hooks, installed: 0, repaired: 0, lines: [] });
  progress.lines.forEach((line) => log(line));

  writeSettings({ ...base, hooks: progress.hooks });

  if (progress.repaired > 0) log(`  Repaired ${progress.repaired} hook timeout(s) (seconds, not milliseconds).`);
  if (progress.installed > 0 || legacyRemoved > 0) {
    log(`\nDone! ${progress.installed} hook(s) installed, ${legacyRemoved} legacy hook(s) removed.`);
  } else {
    log("\nAll hooks were already installed.");
  }
}

export function uninstallHooks(opts?: InstallOptions): void {
  const silent = opts?.silent ?? false;
  const log = silent ? () => {} : console.log.bind(console);

  const settings = readSettings();
  if (!settings.hooks) {
    log("No hooks found to remove.");
    return;
  }

  for (const hook of HOOKS) {
    if (!settings.hooks[hook.event]) continue;

    settings.hooks[hook.event] = settings.hooks[hook.event].filter(
      (entry: any) =>
        !(
          entry.hooks &&
          entry.hooks.some(
            (h: any) => h.command && h.command.includes(hook.marker),
          )
        ),
    );

    if (settings.hooks[hook.event].length === 0)
      delete settings.hooks[hook.event];
    log(`  ${hook.event} hook removed.`);
  }

  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  writeSettings(settings);
  log("\nAll flaio hooks uninstalled.");
}

export function hookStatus(): void {
  const settings = readSettings();
  console.log("Flaio hook status:\n");

  for (const hook of HOOKS) {
    const installed = settings.hooks?.[hook.event]?.some(
      (entry: any) =>
        entry.hooks &&
        entry.hooks.some(
          (h: any) => h.command && h.command.includes(hook.marker),
        ),
    );
    console.log(
      `  ${hook.event}: ${installed ? "INSTALLED" : "not installed"}`,
    );
  }

  console.log(`\n  Settings: ${settingsPath}`);
}

// CLI entry point — only runs when executed directly
const isMain =
  process.argv[1] &&
  resolve(process.argv[1]).replace(/\.[^.]+$/, "") ===
    fileURLToPath(import.meta.url).replace(/\.[^.]+$/, "");

if (isMain) {
  const command = process.argv[2];
  switch (command) {
    case "install":
      installHooks();
      break;
    case "uninstall":
      uninstallHooks();
      break;
    case "status":
      hookStatus();
      break;
    default:
      console.log(
        "Usage: npx tsx src/hooks/install.ts [install|uninstall|status]",
      );
  }
}
