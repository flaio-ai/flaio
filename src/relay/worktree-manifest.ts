// ---------------------------------------------------------------------------
// The ticket worktree manifest (<repo>/.flaio/worktrees/manifest.json).
//
// It lives inside the checkout, so a repository can commit `.flaio`,
// `.flaio/worktrees` or the manifest itself as a symlink (Flaio would then
// overwrite the link's target, or create worktrees outside the repo), or
// commit a manifest whose entries point a ticket agent at another directory
// or name a branch Flaio later deletes. Therefore:
//   - none of those three paths may be a symlink, and the worktrees dir must
//     resolve inside the repo (WorktreePathError otherwise);
//   - the manifest is read with O_NOFOLLOW and written atomically through a
//     fresh temp file;
//   - an entry is kept only when it is exactly what Flaio itself writes for
//     its key: worktree `<repo>/.flaio/worktrees/<key>`, and branch
//     `ticket/<key>` or a key-named branch ("PAY-12-fix-login") that carries
//     this key's mark in .git/config, which no commit can write
//     (branch-marks.ts). The shape of the name alone is never enough.
// ---------------------------------------------------------------------------

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { NO_BRANCH_MARKS, readBranchMarks, type BranchMarks } from "./branch-marks.js";
import { isKeyedBranchName } from "./ticket-branch.js";
import { firstSymlink, readFileNoFollow, writeFileAtomic } from "../workspace/no-symlink.js";

export interface WorktreeEntry {
  ticketId: string;
  branchName: string;
  worktreePath: string;
  projectCwd: string;
  createdAt: number;
}

export interface WorktreeManifest {
  worktrees: Record<string, WorktreeEntry>;
}

export class WorktreePathError extends Error {
  constructor(readonly target: string, reason: string) {
    super(`Refusing to use Flaio worktree path ${target}: ${reason}`);
    this.name = "WorktreePathError";
  }
}

/** A manifest key / worktree dir name, as sanitizeBranchSegment produces it. */
const KEY_RE = /^[a-z0-9][a-z0-9-]{0,49}$/;

/** Directory holding Flaio-created worktrees of a repo. */
export function flaioWorktreesDir(repoRoot: string): string {
  return path.join(repoRoot, ".flaio", "worktrees");
}

export function manifestPath(repoRoot: string): string {
  return path.join(flaioWorktreesDir(repoRoot), "manifest.json");
}

/** Worktree path Flaio uses for a manifest key. */
export function ticketWorktreePath(repoRoot: string, key: string): string {
  return path.join(flaioWorktreesDir(repoRoot), key);
}

function realpathOrNull(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * Throws WorktreePathError when `.flaio`, `.flaio/worktrees` or the manifest
 * is a symlink, or when the worktrees dir resolves outside the repo.
 */
export function assertSafeWorktreesDir(repoRoot: string): void {
  const dir = flaioWorktreesDir(repoRoot);
  const link = firstSymlink([path.dirname(dir), dir, manifestPath(repoRoot)]);
  if (link !== null) throw new WorktreePathError(link, "it is a symlink");
  const realDir = realpathOrNull(dir);
  const realRoot = realpathOrNull(repoRoot) ?? repoRoot;
  if (realDir !== null && !realDir.startsWith(realRoot + path.sep)) {
    throw new WorktreePathError(dir, "it resolves outside the repository");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isOwnBranch = (key: string, branchName: unknown, marks: BranchMarks): boolean =>
  branchName === `ticket/${key}` || (isKeyedBranchName(branchName) && marks.get(branchName) === key);

/** True when `entry` is exactly what Flaio writes for `key` in this repo. */
export function isTrustedEntry(repoRoot: string, key: string, entry: unknown, marks: BranchMarks = NO_BRANCH_MARKS): entry is WorktreeEntry {
  return (
    KEY_RE.test(key) &&
    isRecord(entry) &&
    typeof entry.ticketId === "string" &&
    typeof entry.createdAt === "number" &&
    entry.worktreePath === ticketWorktreePath(repoRoot, key) &&
    isOwnBranch(key, entry.branchName, marks) &&
    entry.projectCwd === repoRoot
  );
}

const rawEntries = (raw: unknown): [string, unknown][] => Object.entries(isRecord(raw) && isRecord(raw.worktrees) ? raw.worktrees : {});

/** The trusted entries of a parsed manifest; anything else is dropped. */
export function trustedManifest(repoRoot: string, raw: unknown, marks: BranchMarks = NO_BRANCH_MARKS): WorktreeManifest {
  const kept = rawEntries(raw).filter(([key, entry]) => isTrustedEntry(repoRoot, key, entry, marks));
  return { worktrees: Object.fromEntries(kept) as Record<string, WorktreeEntry> };
}

function parseJsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

const namesKeyedBranch = ([, entry]: [string, unknown]): boolean => isRecord(entry) && isKeyedBranchName(entry.branchName);

/**
 * The manifest's trusted entries. Missing or invalid JSON reads as empty;
 * an unsafe path (symlink, outside the repo) throws WorktreePathError. Also
 * rejects when git cannot read the marks a key-named entry needs: dropping the
 * entry would lose it at the next write.
 */
export async function readManifest(repoRoot: string): Promise<WorktreeManifest> {
  assertSafeWorktreesDir(repoRoot);
  const text = await readFileNoFollow(manifestPath(repoRoot)).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  const raw = text === null ? null : parseJsonOrNull(text);
  const marks = rawEntries(raw).some(namesKeyedBranch) ? await readBranchMarks(repoRoot) : NO_BRANCH_MARKS;
  return trustedManifest(repoRoot, raw, marks);
}

/** Create `.flaio/worktrees` inside the repo, refusing symlinked components before and after. */
export async function ensureWorktreesDir(repoRoot: string): Promise<string> {
  assertSafeWorktreesDir(repoRoot);
  await fsp.mkdir(flaioWorktreesDir(repoRoot), { recursive: true });
  assertSafeWorktreesDir(repoRoot);
  return flaioWorktreesDir(repoRoot);
}

/** Write the manifest atomically (temp file + rename), never through a symlink. */
export async function writeManifest(repoRoot: string, manifest: WorktreeManifest): Promise<void> {
  await ensureWorktreesDir(repoRoot);
  await writeFileAtomic(manifestPath(repoRoot), JSON.stringify(manifest, null, 2) + "\n", 0o644);
}
