#!/usr/bin/env node
// ---------------------------------------------------------------------------
// The legacy per-app hooks (`npx tsx …/hooks/{hook,post-tool-hook,
// notification-hook}.ts`) are no longer installed: `npx` resolves `tsx` from
// the session's project directory (its node_modules/.bin or its .npmrc
// registry), so any repository could run code through them. Their features
// now come from relay-hook-rpc.mjs, run by absolute path (see
// claude-hooks-config.ts and global-setup.ts).
//
// This module removes those entries from the user's Claude settings, and only
// those: every other hook, Flaio's current ones included, stays as it is.
// An unparseable settings file is never rewritten.
// ---------------------------------------------------------------------------

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  allHookCommands,
  backupFile,
  claudePaths,
  FLAIO_PACKAGE_NAMES,
  isLegacyFlaioHookCommand,
  legacyNpxHookScript,
  planLegacyHookCleanup,
  readSettingsFile,
  writeSettingsFile,
  type ClaudeSettings,
} from "../daemon/global-setup.js";

export interface LegacyCleanupResult {
  /** One line per removed hook command. Empty: nothing to remove. */
  removed: string[];
  /** Backup of the settings file taken before the write, or null when nothing changed. */
  backup: string | null;
}

/** The `name` of the nearest package.json at or above `dir`; null when there is none or it has no name. */
async function nearestPackageName(dir: string): Promise<string | null> {
  const text = await fs.readFile(path.join(dir, "package.json"), "utf-8").catch(() => null);
  if (text !== null) return packageNameOf(text);
  const parent = path.dirname(dir);
  return parent === dir ? null : nearestPackageName(parent);
}

function packageNameOf(packageJson: string): string | null {
  try {
    const parsed: unknown = JSON.parse(packageJson);
    const name = typeof parsed === "object" && parsed !== null ? (parsed as { name?: unknown }).name : undefined;
    return typeof name === "string" ? name : null;
  } catch {
    return null;
  }
}

/** Legacy-format commands whose path doesn't name Flaio but whose script sits in a Flaio package (a renamed clone). */
async function legacyCommandsInFlaioPackages(settings: ClaudeSettings): Promise<ReadonlySet<string>> {
  const candidates = allHookCommands(settings).filter((c) => legacyNpxHookScript(c) !== null && !isLegacyFlaioHookCommand(c));
  const owned = await Promise.all(
    candidates.map(async (c) => {
      const name = await nearestPackageName(path.dirname(legacyNpxHookScript(c) ?? "/"));
      return name !== null && FLAIO_PACKAGE_NAMES.has(name) ? [c] : [];
    }),
  );
  return new Set(owned.flat());
}

/**
 * Remove Flaio's legacy `npx tsx` hooks from a Claude settings file. Throws,
 * without writing, when the file cannot be parsed.
 */
export async function removeLegacyHooks(
  settingsPath: string = claudePaths().settingsPath,
  now: Date = new Date(),
): Promise<LegacyCleanupResult> {
  const settings = await readSettingsFile(settingsPath);
  const inFlaioPackages = await legacyCommandsInFlaioPackages(settings);
  const plan = planLegacyHookCleanup(settings, (c) => isLegacyFlaioHookCommand(c) || inFlaioPackages.has(c));
  if (plan.changes.length === 0) return { removed: [], backup: null };
  const backup = await backupFile(settingsPath, now);
  await writeSettingsFile(settingsPath, plan.next);
  return { removed: plan.changes, backup };
}

function printCleanup(result: LegacyCleanupResult): void {
  if (result.removed.length === 0) {
    process.stdout.write("No legacy Flaio hooks found.\n");
    return;
  }
  result.removed.forEach((line) => process.stdout.write(`  ${line}\n`));
  if (result.backup) process.stdout.write(`Backup: ${result.backup}\n`);
}

function runCli(command: string | undefined): void {
  if (command === "uninstall" || command === "cleanup") {
    removeLegacyHooks()
      .then(printCleanup)
      .catch((err: unknown) => {
        process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(1);
      });
    return;
  }
  process.stdout.write(
    "Flaio no longer installs per-app `npx tsx` hooks. Use `flaio setup --global` (or `flaio setup-hooks`).\n" +
      "Usage: tsx src/hooks/install.ts uninstall   (removes the legacy hooks)\n",
  );
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]).replace(/\.[^.]+$/, "") === fileURLToPath(import.meta.url).replace(/\.[^.]+$/, "");

if (isMain) runCli(process.argv[2]);
