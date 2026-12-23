// ---------------------------------------------------------------------------
// Which branch a ticket's new worktree goes on.
//
// A branch the ticket already has is kept, whatever its key and title are now.
// Otherwise the branch is named by the key. A key-named branch that exists
// here or on origin without this ticket's mark belongs to a person: it is
// never adopted, and the ticket gets `ticket/<id>` instead.
// ---------------------------------------------------------------------------

import { makeDebugLog } from "../connectors/debug.js";
import { branchesMarkedFor, markBranch, readBranchMarks } from "./branch-marks.js";
import { runSafeGit, snapshotRepoConfig, trustedGitConfig } from "./safe-git.js";
import { isBranchNameTaken, keyedBranchName, type TicketBranchNaming } from "./ticket-branch.js";

const debugLog = makeDebugLog("worktree");
const REMOTE_CHECK_TIMEOUT_MS = 10_000;

export interface WorktreeBranch {
  branchName: string;
  /** False: `git worktree add` has to create it. */
  exists: boolean;
}

export interface TicketBranchRequest {
  /** The ticket's key in the worktree manifest. */
  manifestKey: string;
  naming: TicketBranchNaming;
  /** Branch of the ticket's trusted manifest entry, when it has one. */
  recordedBranch: string | null;
}

/** The branch of a ticket without a usable key; the manifest key is the sanitised ticket id. */
const idBranchName = (manifestKey: string): string => `ticket/${manifestKey}`;

async function refsUnder(repoRoot: string, namespace: string): Promise<string[]> {
  const { stdout } = await runSafeGit(repoRoot, ["for-each-ref", "--format=%(refname)", namespace]);
  return stdout
    .split("\n")
    .filter((ref) => ref !== "")
    .map((ref) => ref.slice(namespace.length + 1));
}

const withoutRemoteName = (ref: string): string => ref.slice(ref.indexOf("/") + 1);

/** Asks origin itself: a branch pushed since the last fetch is a person's too. Offline or no origin: false. */
async function isOnOrigin(repoRoot: string, branchName: string): Promise<boolean> {
  const [trusted, { blanks }] = await Promise.all([trustedGitConfig(), snapshotRepoConfig(repoRoot)]);
  const { stdout } = await runSafeGit(repoRoot, ["ls-remote", "--heads", "origin", `refs/heads/${branchName}`], {
    auth: true,
    trusted,
    config: blanks,
    timeoutMs: REMOTE_CHECK_TIMEOUT_MS,
  });
  return stdout.trim() !== "";
}

async function isTaken(repoRoot: string, branchName: string, localBranches: readonly string[]): Promise<boolean> {
  if (isBranchNameTaken(branchName, localBranches)) return true;
  const fetched = await refsUnder(repoRoot, "refs/remotes");
  if (isBranchNameTaken(branchName, fetched.map(withoutRemoteName))) return true;
  return isOnOrigin(repoRoot, branchName).catch((err: Error) => {
    debugLog(`worktree: could not ask origin for ${branchName}: ${err.message}`);
    return false;
  });
}

/** Creates the branch at HEAD and marks it; a branch that cannot be marked is removed again. */
async function createMarkedBranch(repoRoot: string, branchName: string, manifestKey: string): Promise<void> {
  await runSafeGit(repoRoot, ["branch", "--no-track", branchName, "HEAD"]);
  await markBranch(repoRoot, branchName, manifestKey).catch(async (err: Error) => {
    await runSafeGit(repoRoot, ["branch", "-D", branchName]);
    throw err;
  });
}

async function newTicketBranch(repoRoot: string, { manifestKey, naming }: TicketBranchRequest, localBranches: readonly string[]): Promise<WorktreeBranch> {
  const fallback = { branchName: idBranchName(manifestKey), exists: false };
  const keyed = keyedBranchName(naming.key, naming.title ?? "");
  if (keyed === null) return fallback;
  if (await isTaken(repoRoot, keyed, localBranches)) {
    debugLog(`worktree: branch ${keyed} exists and Flaio did not create it for ticket ${manifestKey}; using ${fallback.branchName}`);
    return fallback;
  }
  return createMarkedBranch(repoRoot, keyed, manifestKey)
    .then(() => ({ branchName: keyed, exists: true }))
    .catch((err: Error) => {
      debugLog(`worktree: could not create ${keyed} (${err.message}); using ${fallback.branchName}`);
      return fallback;
    });
}

/** The branch for the ticket's worktree. Creates and marks a key-named one; `ticket/<id>` is left to `git worktree add`. */
export async function branchForWorktree(repoRoot: string, request: TicketBranchRequest): Promise<WorktreeBranch> {
  const { manifestKey, recordedBranch } = request;
  const [localBranches, marks] = await Promise.all([refsUnder(repoRoot, "refs/heads"), readBranchMarks(repoRoot)]);
  const own = [recordedBranch, ...branchesMarkedFor(marks, manifestKey), idBranchName(manifestKey)].find(
    (branch): branch is string => branch !== null && localBranches.includes(branch),
  );
  return own === undefined ? newTicketBranch(repoRoot, request, localBranches) : { branchName: own, exists: true };
}

/** The branch of a worktree found without a manifest entry: the one checked out when it carries the ticket's mark, else `ticket/<id>`. */
export async function branchOfFoundWorktree(repoRoot: string, worktreePath: string, manifestKey: string): Promise<string> {
  const marks = await readBranchMarks(repoRoot);
  const checkedOut = await runSafeGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"])
    .then(({ stdout }) => stdout.trim())
    .catch(() => "");
  return marks.get(checkedOut) === manifestKey ? checkedOut : idBranchName(manifestKey);
}
