// ---------------------------------------------------------------------------
// Whether a path under <repo>/.flaio/worktrees/ is a worktree Flaio may reuse.
//
// A repository can commit `.flaio/worktrees/<key>` itself, for example as a
// symlink to another directory: reusing it would start the ticket agent there,
// and auto-save would `git add -A && git commit` in it. A path is reused only
// when it is a real directory (not a symlink), resolves inside the repo's
// worktrees dir, and is registered in `git worktree list`.
// ---------------------------------------------------------------------------

import fsp from "node:fs/promises";
import path from "node:path";
import { runSafeGit } from "./safe-git.js";
import { flaioWorktreesDir, WorktreePathError } from "./worktree-manifest.js";

/** Optional `-c` overrides for the git call (PR jobs blank the repo's program keys). */
export interface WorktreeListOptions {
  config?: readonly string[];
}

function worktreeLinePath(line: string): string | null {
  return line.startsWith("worktree ") ? line.slice("worktree ".length).trim() : null;
}

/** Absolute (real) paths of the registered worktrees of a repo that live under `.flaio/worktrees/`. */
export async function listFlaioWorktreePaths(repoRoot: string, opts: WorktreeListOptions = {}): Promise<string[]> {
  const { stdout } = await runSafeGit(repoRoot, ["worktree", "list", "--porcelain"], { config: opts.config, timeoutMs: 30_000 });
  const base = await fsp.realpath(flaioWorktreesDir(repoRoot)).catch(() => flaioWorktreesDir(repoRoot));
  const listed = stdout
    .split("\n")
    .map(worktreeLinePath)
    .filter((p): p is string => p !== null);
  const real = await Promise.all(listed.map((p) => fsp.realpath(p).catch(() => p)));
  return real.filter((p) => p.startsWith(base + path.sep));
}

/** True when something (file, directory, symlink, even a dangling one) is at `p`. */
export async function lexists(p: string): Promise<boolean> {
  return fsp
    .lstat(p)
    .then(() => true)
    .catch(() => false);
}

/** True when `p` is a real directory inside the repo's worktrees dir that git lists as a worktree. */
export async function isReusableWorktree(repoRoot: string, p: string): Promise<boolean> {
  const st = await fsp.lstat(p).catch(() => null);
  if (st === null || !st.isDirectory()) return false;
  const [real, base] = await Promise.all([fsp.realpath(p), fsp.realpath(flaioWorktreesDir(repoRoot))]);
  if (!real.startsWith(base + path.sep)) return false;
  const registered = await listFlaioWorktreePaths(repoRoot).catch(() => [] as string[]);
  return registered.includes(real);
}

/**
 * Whether there is a worktree to reuse at `p`: false when nothing is there,
 * true for a trusted worktree. Throws WorktreePathError when something else
 * (a symlink, a plain directory git doesn't know) sits at the path.
 */
export async function existingTrustedWorktree(repoRoot: string, p: string): Promise<boolean> {
  if (!(await lexists(p))) return false;
  if (await isReusableWorktree(repoRoot, p)) return true;
  throw new WorktreePathError(p, "it is not a git worktree Flaio created (a symlink, or a directory git doesn't list)");
}
