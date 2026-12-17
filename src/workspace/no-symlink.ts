// Symlink-safe file access for paths inside a checkout (.flaio/ticket/*,
// .flaio/worktrees/manifest.json): a repository can commit any of them as a
// symlink, so every component Flaio writes through must be a real file or
// directory, reads don't follow links, and writes go to a fresh temp file
// that is renamed over the target (rename replaces a link, never follows it).

import fs from "node:fs";
import fsp from "node:fs/promises";

const READ_NOFOLLOW = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

/** True when `p` exists and is a symlink. */
export function isSymlinkSync(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/** The first of `paths` that is a symlink, or null. */
export function firstSymlink(paths: readonly string[]): string | null {
  return paths.find(isSymlinkSync) ?? null;
}

/** Read a file without following a symlink at its own path (ELOOP when it is one). */
export async function readFileNoFollow(filePath: string): Promise<string> {
  const handle = await fsp.open(filePath, READ_NOFOLLOW);
  return handle.readFile("utf-8").finally(() => handle.close());
}

/** Write through a fresh temp file ("wx": never an existing file or link) renamed over `filePath`. */
export async function writeFileAtomic(filePath: string, content: string, mode = 0o600): Promise<void> {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, content, { encoding: "utf-8", flag: "wx", mode });
  await fsp.rename(tmp, filePath).catch(async (err: unknown) => {
    await fsp.rm(tmp, { force: true });
    throw err;
  });
}
