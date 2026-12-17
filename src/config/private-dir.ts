// ---------------------------------------------------------------------------
// Owner-only directories: Flaio's config dir (tokens), its run dir (sockets,
// heartbeat). mkdir's `mode` only applies when the directory is created, so
// an existing directory is checked and tightened as well.
// ---------------------------------------------------------------------------

import fs from "node:fs";
import fsp from "node:fs/promises";

const GROUP_OR_OTHER_BITS = 0o077;

function hasOwnerCheck(): boolean {
  return process.platform !== "win32" && typeof process.getuid === "function";
}

/** True when `st` is a real directory (not a symlink) owned by this user. */
function isOwnDirectory(st: fs.Stats): boolean {
  return st.isDirectory() && (!hasOwnerCheck() || st.uid === process.getuid?.());
}

/**
 * True when `dir` is a real directory owned by this user that nobody else
 * can enter or write. Missing directories and lstat errors are false.
 */
export function isPrivateDir(dir: string): boolean {
  if (!hasOwnerCheck()) return true;
  try {
    const st = fs.lstatSync(dir);
    return isOwnDirectory(st) && (st.mode & GROUP_OR_OTHER_BITS) === 0;
  } catch {
    return false;
  }
}

/** chmod 0700 an existing directory we own; anything else (missing, a symlink, someone else's) is left alone. */
export async function tightenPrivateDir(dir: string): Promise<void> {
  if (!hasOwnerCheck()) return;
  const st = await fsp.lstat(dir).catch(() => null);
  if (st === null || !isOwnDirectory(st) || (st.mode & GROUP_OR_OTHER_BITS) === 0) return;
  await fsp.chmod(dir, 0o700);
}

/** Synchronous tightenPrivateDir, for startup paths that are synchronous. Never throws. */
export function tightenPrivateDirSync(dir: string): void {
  if (!hasOwnerCheck()) return;
  try {
    const st = fs.lstatSync(dir);
    if (isOwnDirectory(st) && (st.mode & GROUP_OR_OTHER_BITS) !== 0) fs.chmodSync(dir, 0o700);
  } catch {
    // Missing or unreadable: nothing to tighten.
  }
}

/**
 * Create `dir` (0700, parents included) or validate an existing one: it must
 * be a real directory owned by this user, and it is tightened to 0700.
 * Throws when it is not ours, so callers never put sockets or state there.
 */
export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!hasOwnerCheck()) return;
  const st = fs.lstatSync(dir);
  if (!isOwnDirectory(st)) {
    throw new Error(`Refusing to use ${dir}: it is not a directory owned by the current user. Remove it and restart Flaio.`);
  }
  if ((st.mode & GROUP_OR_OTHER_BITS) !== 0) fs.chmodSync(dir, 0o700);
}
