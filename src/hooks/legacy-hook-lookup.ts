// ---------------------------------------------------------------------------
// Which hook commands in the exact legacy `npx tsx <abs>/…/hooks/<hook>.ts`
// format are Flaio's to remove, decided at the I/O edge:
//   - the path names Flaio (flaio-hook-commands.ts, pure);
//   - the script sits in a package Flaio shipped under (nearest package.json);
//   - the script no longer exists, whatever the path says: `npx` then
//     resolves `tsx` from the session's project directory (its node_modules or
//     .npmrc registry), so the entry can only ever run a repository's code,
//     never the hook it named.
// Used by the TUI start (hooks/install.ts) and `flaio setup --global`.
// Anything not in that exact format is never touched.
// ---------------------------------------------------------------------------

import fs from "node:fs/promises";
import path from "node:path";
import { FLAIO_PACKAGE_NAMES, isLegacyFlaioHookCommand, legacyNpxHookScript } from "../daemon/flaio-hook-commands.js";
import { allHookCommands, type HookCommandFilter } from "../daemon/hook-removal.js";
import type { ClaudeSettings } from "../daemon/global-setup-io.js";

function packageNameOf(packageJson: string): string | null {
  try {
    const parsed: unknown = JSON.parse(packageJson);
    const name = typeof parsed === "object" && parsed !== null ? (parsed as { name?: unknown }).name : undefined;
    return typeof name === "string" ? name : null;
  } catch {
    return null;
  }
}

/** The `name` of the nearest package.json at or above `dir`; null when there is none or it has no name. */
async function nearestPackageName(dir: string): Promise<string | null> {
  const text = await fs.readFile(path.join(dir, "package.json"), "utf-8").catch(() => null);
  if (text !== null) return packageNameOf(text);
  const parent = path.dirname(dir);
  return parent === dir ? null : nearestPackageName(parent);
}

/**
 * The script is gone: stat says ENOENT (or ENOTDIR, a path through a file).
 * Any other error (permissions, I/O) leaves the entry alone.
 */
function isScriptMissing(script: string): Promise<boolean> {
  return fs
    .stat(script)
    .then(() => false)
    .catch((err: NodeJS.ErrnoException) => err.code === "ENOENT" || err.code === "ENOTDIR");
}

/** Is this legacy-format script gone, or inside a Flaio package? */
async function isRemovableLegacyScript(script: string): Promise<boolean> {
  if (await isScriptMissing(script)) return true;
  const name = await nearestPackageName(path.dirname(script));
  return name !== null && FLAIO_PACKAGE_NAMES.has(name);
}

/** Legacy-format commands the path alone doesn't mark as Flaio's but that are to be removed. */
export async function removableLegacyCommands(settings: ClaudeSettings): Promise<ReadonlySet<string>> {
  const candidates = allHookCommands(settings).flatMap((command) => {
    const script = legacyNpxHookScript(command);
    return script !== null && !isLegacyFlaioHookCommand(command) ? [{ command, script }] : [];
  });
  const removable = await Promise.all(
    candidates.map(async ({ command, script }) => ((await isRemovableLegacyScript(script)) ? [command] : [])),
  );
  return new Set(removable.flat());
}

/** The legacy hooks to remove from these settings: Flaio-named ones plus the ones found on disk. */
export async function legacyHookFilter(settings: ClaudeSettings): Promise<HookCommandFilter> {
  const found = await removableLegacyCommands(settings);
  return (command) => isLegacyFlaioHookCommand(command) || found.has(command);
}
