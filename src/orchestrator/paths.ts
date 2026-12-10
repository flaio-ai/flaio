// ---------------------------------------------------------------------------
// Where the orchestrator may start sessions.
//
// `orchestrator.allowedDirs` lists directories; a session may be started in
// one of them or anywhere below. Both sides are compared as real paths, so
// `..` segments and symlinks that lead out of an allowed directory are
// refused.
// ---------------------------------------------------------------------------

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type AllowedCwdResult = { ok: true; path: string } | { ok: false; reason: string };

/** Expand a leading `~` to the home directory. */
export function expandHome(p: string, home: string = os.homedir()): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return path.join(home, p.slice(2));
  return p;
}

function realDir(p: string): string | null {
  try {
    const real = fs.realpathSync(p);
    return fs.statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function isInside(child: string, root: string): boolean {
  if (child === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return child.startsWith(prefix);
}

/**
 * Resolve `cwd` and check it against the allowed directories. Returns the
 * real path to start the session in, or the reason it is refused.
 */
export function resolveAllowedCwd(cwd: string, allowedDirs: readonly string[], home?: string): AllowedCwdResult {
  if (allowedDirs.length === 0) {
    return { ok: false, reason: "no directories are allowed: add them to orchestrator.allowedDirs in the Flaio settings" };
  }
  if (cwd.includes("\0")) return { ok: false, reason: "the directory is not a valid path" };
  const expanded = expandHome(cwd.trim(), home);
  if (!path.isAbsolute(expanded)) return { ok: false, reason: "the directory must be an absolute path" };

  const real = realDir(expanded);
  if (!real) return { ok: false, reason: "the directory does not exist or is not a directory" };

  for (const dir of allowedDirs) {
    const root = expandHome(dir.trim(), home);
    if (!root || !path.isAbsolute(root)) continue;
    const realRoot = realDir(root);
    if (realRoot && isInside(real, realRoot)) return { ok: true, path: real };
  }
  return { ok: false, reason: "the directory is outside orchestrator.allowedDirs" };
}
