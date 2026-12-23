// ---------------------------------------------------------------------------
// WorktreeManager — git worktree lifecycle for per-ticket isolation
// ---------------------------------------------------------------------------

import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import fsp from "node:fs/promises";
import path from "node:path";
import { makeDebugLog } from "../connectors/debug.js";
import { runSafeGit } from "./safe-git.js";
import {
  assertSafeWorktreesDir,
  ensureWorktreesDir,
  flaioWorktreesDir,
  readManifest,
  ticketWorktreePath,
  writeManifest,
  type WorktreeManifest,
} from "./worktree-manifest.js";
import { existingTrustedWorktree, isReusableWorktree } from "./worktree-trust.js";
import { sanitizeBranchSegment, type TicketBranchNaming } from "./ticket-branch.js";
import { branchForWorktree, branchOfFoundWorktree, type WorktreeBranch } from "./ticket-worktree-branch.js";

const execFile = promisify(execFileCb);
const debugLog = makeDebugLog("worktree");

async function pathExists(p: string): Promise<boolean> {
  try { await fsp.access(p); return true; } catch { return false; }
}

// ---------------------------------------------------------------------------
// Concurrency — serialize manifest read-modify-write per repo root
// ---------------------------------------------------------------------------

const manifestLocks = new Map<string, Promise<void>>();

async function withManifestLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  const prev = manifestLocks.get(repoRoot) ?? Promise.resolve();
  let resolve: (() => void) | undefined;
  const next = new Promise<void>((r) => {
    resolve = r;
  });
  manifestLocks.set(repoRoot, next);

  await prev;
  try {
    return await fn();
  } finally {
    resolve?.();
    // Clean up: if this promise is still the latest, remove the entry
    if (manifestLocks.get(repoRoot) === next) {
      manifestLocks.delete(repoRoot);
    }
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type { WorktreeEntry, WorktreeManifest } from "./worktree-manifest.js";
export { flaioWorktreesDir, WorktreePathError } from "./worktree-manifest.js";
export { listFlaioWorktreePaths } from "./worktree-trust.js";
export { sanitizeBranchSegment } from "./ticket-branch.js";

export interface WorktreeInfo {
  worktreePath: string;
  branchName: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function isGitRepo(cwd: string): Promise<boolean> {
  try {
    await execFile("git", ["rev-parse", "--is-inside-work-tree"], { cwd });
    return true;
  } catch {
    return false;
  }
}

async function getRepoRoot(cwd: string): Promise<string> {
  const { stdout } = await execFile("git", ["rev-parse", "--show-toplevel"], { cwd });
  return stdout.trim();
}

// ---------------------------------------------------------------------------
// Manifest I/O: symlink-safe, entries validated (see worktree-manifest.ts)
// ---------------------------------------------------------------------------

/** The manifest's trusted entries; throws WorktreePathError when `.flaio` paths are unsafe. */
export async function getManifest(repoRoot: string): Promise<WorktreeManifest> {
  return readManifest(repoRoot);
}

// ---------------------------------------------------------------------------
// Core functions
// ---------------------------------------------------------------------------

interface TicketWorktree extends WorktreeInfo {
  ticketId: string;
  manifestKey: string;
}

async function recordWorktree(repoRoot: string, manifest: WorktreeManifest, worktree: TicketWorktree): Promise<WorktreeInfo> {
  const { ticketId, manifestKey, worktreePath, branchName } = worktree;
  const entry = { ticketId, branchName, worktreePath, projectCwd: repoRoot, createdAt: Date.now() };
  await writeManifest(repoRoot, { worktrees: { ...manifest.worktrees, [manifestKey]: entry } });
  return { worktreePath, branchName };
}

async function addWorktree(repoRoot: string, worktreePath: string, { branchName, exists }: WorktreeBranch): Promise<void> {
  const target = exists ? [worktreePath, branchName] : ["-b", branchName, worktreePath];
  await execFile("git", ["worktree", "add", ...target], { cwd: repoRoot });
  debugLog(`worktree: created worktree at ${worktreePath} on branch ${branchName}`);
}

/** The ticket's worktree: the one it has, else a new one. Runs under the manifest lock. */
async function ensureTicketWorktree(repoRoot: string, ticketId: string, naming: TicketBranchNaming): Promise<WorktreeInfo> {
  const manifestKey = sanitizeBranchSegment(ticketId);
  const worktreePath = ticketWorktreePath(repoRoot, manifestKey);
  const manifest = await getManifest(repoRoot);
  const existing = manifest.worktrees[manifestKey];

  if (await existingTrustedWorktree(repoRoot, worktreePath)) {
    debugLog(`worktree: reusing existing worktree for ${ticketId} at ${worktreePath}`);
    if (existing) return { worktreePath, branchName: existing.branchName };
    const branchName = await branchOfFoundWorktree(repoRoot, worktreePath, manifestKey);
    return recordWorktree(repoRoot, manifest, { ticketId, manifestKey, worktreePath, branchName });
  }

  // Inside the repo and not through a committed symlink
  await ensureWorktreesDir(repoRoot);
  const branch = await branchForWorktree(repoRoot, { manifestKey, naming, recordedBranch: existing?.branchName ?? null });
  await addWorktree(repoRoot, worktreePath, branch);
  return recordWorktree(repoRoot, manifest, { ticketId, manifestKey, worktreePath, branchName: branch.branchName });
}

/**
 * Create a git worktree for a ticket, on a branch named by its key when it has
 * one. Idempotent: returns the existing worktree, on the branch it has, if one
 * exists. Returns null if cwd is not a git repo.
 */
export async function createWorktree(cwd: string, ticketId: string, naming: TicketBranchNaming = {}): Promise<WorktreeInfo | null> {
  try {
    if (!(await isGitRepo(cwd))) {
      debugLog(`worktree: ${cwd} is not a git repo, skipping worktree creation`);
      return null;
    }
    const repoRoot = await getRepoRoot(cwd);
    return await withManifestLock(repoRoot, () => ensureTicketWorktree(repoRoot, ticketId, naming));
  } catch (err) {
    debugLog(`worktree: createWorktree failed: ${err}`);
    return null;
  }
}

/**
 * Auto-save uncommitted changes in a worktree with a WIP commit.
 * Returns true if a WIP commit was created.
 */
export async function autoSaveWorktree(
  worktreePath: string,
  ticketId: string,
): Promise<boolean> {
  try {
    const { stdout } = await execFile("git", ["status", "--porcelain"], { cwd: worktreePath });
    if (!stdout.trim()) return false;

    await execFile("git", ["add", "-A"], { cwd: worktreePath });
    await execFile("git", ["commit", "-m", `WIP: auto-save for ticket ${ticketId}`], {
      cwd: worktreePath,
    });
    debugLog(`worktree: auto-saved uncommitted changes for ticket ${ticketId}`);
    return true;
  } catch (err) {
    debugLog(`worktree: autoSaveWorktree failed: ${err}`);
    return false;
  }
}

/**
 * Remove a worktree. Auto-commits dirty changes first.
 * By default keeps the branch (for PR creation).
 */
export async function removeWorktree(
  cwd: string,
  ticketId: string,
  deleteBranch = false,
): Promise<void> {
  try {
    if (!(await isGitRepo(cwd))) return;

    const repoRoot = await getRepoRoot(cwd);

    await withManifestLock(repoRoot, async () => {
      const sanitized = sanitizeBranchSegment(ticketId);
      const manifest = await getManifest(repoRoot);
      const entry = manifest.worktrees[sanitized];
      if (!entry) return;

      // Auto-commit if dirty (only in a worktree Flaio created, never through a committed symlink)
      if (await isReusableWorktree(repoRoot, entry.worktreePath)) {
        await autoSaveWorktree(entry.worktreePath, ticketId);

        // Remove the worktree — try without --force first
        try {
          await execFile("git", ["worktree", "remove", entry.worktreePath], {
            cwd: repoRoot,
          });
        } catch {
          // Fall back to --force only if normal remove fails (e.g. stale lock)
          try {
            await execFile("git", ["worktree", "remove", entry.worktreePath, "--force"], {
              cwd: repoRoot,
            });
          } catch (err) {
            debugLog(`worktree: git worktree remove --force failed: ${err}`);
          }
        }
      }

      // Optionally delete the branch
      if (deleteBranch) {
        try {
          await execFile("git", ["branch", "-D", entry.branchName], { cwd: repoRoot });
        } catch (err) {
          debugLog(`worktree: branch delete failed: ${err}`);
        }
      }

      // NOTE: Do NOT run `git worktree prune` here — it can interfere with
      // other worktrees being created concurrently. Pruning is only done at
      // startup via pruneStaleEntries().

      // Remove manifest entry
      delete manifest.worktrees[sanitized];
      await writeManifest(repoRoot, manifest);

      debugLog(`worktree: removed worktree for ticket ${ticketId}`);
    });
  } catch (err) {
    debugLog(`worktree: removeWorktree failed: ${err}`);
  }
}

/**
 * Auto-save all tracked worktrees for a given project directory.
 * Called during graceful CLI shutdown.
 */
export async function autoSaveAllWorktrees(projectCwd: string): Promise<void> {
  try {
    if (!(await isGitRepo(projectCwd))) return;

    const repoRoot = await getRepoRoot(projectCwd);
    const manifest = await getManifest(repoRoot);

    for (const [, entry] of Object.entries(manifest.worktrees)) {
      if (entry.projectCwd === repoRoot && await isReusableWorktree(repoRoot, entry.worktreePath)) {
        await autoSaveWorktree(entry.worktreePath, entry.ticketId);
      }
    }
  } catch (err) {
    debugLog(`worktree: autoSaveAllWorktrees failed: ${err}`);
  }
}

/**
 * Validate manifest entries against disk state. Prune stale entries.
 * Called on CLI startup.
 */
export async function pruneStaleEntries(projectCwd: string): Promise<void> {
  try {
    if (!(await isGitRepo(projectCwd))) return;

    const repoRoot = await getRepoRoot(projectCwd);
    const manifest = await getManifest(repoRoot);
    let changed = false;

    for (const [key, entry] of Object.entries(manifest.worktrees)) {
      if (!await pathExists(entry.worktreePath)) {
        debugLog(`worktree: pruning stale manifest entry for ${entry.ticketId}`);
        delete manifest.worktrees[key];
        changed = true;
      }
    }

    if (changed) {
      await writeManifest(repoRoot, manifest);
      // Also prune git's internal worktree references
      try {
        await execFile("git", ["worktree", "prune"], { cwd: repoRoot });
      } catch {
        // best effort
      }
    }
  } catch (err) {
    debugLog(`worktree: pruneStaleEntries failed: ${err}`);
  }
}

/**
 * Make sure `.flaio/` is listed in the repo's info/exclude so ticket workspace
 * files (.flaio/ticket/*) and nested worktrees never end up in commits.
 * Resolves the exclude file via `git rev-parse --git-path info/exclude`, which
 * points at the common git dir for linked worktrees. No-op outside git repos.
 * Returns true when the pattern is present afterwards.
 */
export async function ensureFlaioExcluded(cwd: string, pattern = ".flaio/"): Promise<boolean> {
  try {
    if (!(await isGitRepo(cwd))) return false;
    const { stdout } = await execFile("git", ["rev-parse", "--git-path", "info/exclude"], { cwd });
    const rel = stdout.trim();
    if (!rel) return false;
    const excludePath = path.isAbsolute(rel) ? rel : path.join(cwd, rel);

    let current = "";
    try {
      current = await fsp.readFile(excludePath, "utf-8");
    } catch {
      // Missing file — created below
    }
    const bare = pattern.replace(/\/$/, "");
    const lines = current.split(/\r?\n/).map((l) => l.trim());
    if (lines.some((l) => l === pattern || l === bare || l === `/${bare}` || l === `/${pattern}`)) {
      return true;
    }

    await fsp.mkdir(path.dirname(excludePath), { recursive: true });
    const prefix = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
    await fsp.appendFile(excludePath, `${prefix}# Flaio ticket workspace\n${pattern}\n`, "utf-8");
    debugLog(`worktree: added ${pattern} to ${excludePath}`);
    return true;
  } catch (err) {
    debugLog(`worktree: ensureFlaioExcluded failed: ${err}`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Detached worktrees at a fetched commit (pull request jobs)
//
// Unlike ticket worktrees these create no branch and are not in the manifest
// (ticket cleanup and shutdown auto-save never see them): the PR job that
// created one removes it when it ends, and a later job for the same PR sweeps
// any left behind by a crash (see src/relay/pr-checkout.ts).
// ---------------------------------------------------------------------------

/** Git config that keeps repo-provided hooks (husky & co.) from running on our git calls. */
export const NO_HOOKS_CONFIG = ["-c", "core.hooksPath=/dev/null"] as const;

/**
 * Optional hardening for the detached-worktree helpers: `-c` overrides
 * (e.g. blanks for program keys of the repo config) applied on top of
 * runSafeGit's defaults. PR jobs always pass through here.
 */
export interface DetachedGitOptions {
  config?: readonly string[];
}

/**
 * Add a worktree at `<repoRoot>/.flaio/worktrees/<name>` with a detached HEAD
 * at `commit` (no branch is created, the user's checkout and branches are not
 * touched). A worktree or directory already at that path is removed first.
 */
export async function addDetachedWorktree(
  repoRoot: string,
  name: string,
  commit: string,
  opts: DetachedGitOptions = {},
): Promise<string> {
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(name) || name.includes("..")) {
    throw new Error(`Invalid worktree name: ${name}`);
  }
  const worktreePath = path.join(flaioWorktreesDir(repoRoot), name);
  return withManifestLock(repoRoot, async () => {
    await removeWorktreeAt(repoRoot, worktreePath, opts);
    await ensureWorktreesDir(repoRoot);
    // Hardened: no hooks, no filters / smudge (LFS), no submodule recursion.
    await runSafeGit(repoRoot, ["worktree", "add", "--detach", worktreePath, commit], {
      config: opts.config,
      timeoutMs: 120_000,
    });
    debugLog(`worktree: added detached worktree ${worktreePath} at ${commit}`);
    return worktreePath;
  });
}

/**
 * Remove a Flaio-created detached worktree, discarding any changes in it (the
 * caller has already pushed or reported what it needed). Missing paths are fine.
 */
export async function removeDetachedWorktree(repoRoot: string, worktreePath: string, opts: DetachedGitOptions = {}): Promise<void> {
  await withManifestLock(repoRoot, () => removeWorktreeAt(repoRoot, worktreePath, opts));
}

async function removeWorktreeAt(repoRoot: string, worktreePath: string, opts: DetachedGitOptions = {}): Promise<void> {
  const base = flaioWorktreesDir(repoRoot);
  if (!path.resolve(worktreePath).startsWith(path.resolve(base) + path.sep)) {
    throw new Error(`Refusing to remove ${worktreePath}: not a Flaio worktree of ${repoRoot}`);
  }
  assertSafeWorktreesDir(repoRoot);
  try {
    // The worktree held agent-touched content: hardened git, never its own config.
    await runSafeGit(repoRoot, ["worktree", "remove", "--force", "--force", worktreePath], { config: opts.config, timeoutMs: 60_000 });
    return;
  } catch {
    // Not a registered worktree, or its directory is gone: rm + prune below.
  }
  await fsp.rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
  // Drop the administrative entry of a worktree whose directory vanished
  // (runs under the repo lock, so no Flaio worktree is being created).
  await runSafeGit(repoRoot, ["worktree", "prune"], { config: opts.config, timeoutMs: 30_000 }).catch(() => undefined);
}
