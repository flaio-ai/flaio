// ---------------------------------------------------------------------------
// Which branch a ticket's new worktree goes on.
//
// A branch the ticket already has is kept, whatever its key and title are now.
// A checkout that lacks it (another machine, a fresh clone) continues the
// commits of the branch the relay recorded from this ticket's own claims. A
// claim is not a push and a fetched branch carries no mark, so a key-named one
// may be a person's. It is adopted (marked, continued and pushed to) only when
// it contains the last commit a job of this ticket pushed, as the relay reports
// it, and origin's default branch does not: once merged, that commit is in every
// branch a person makes from there. Commits a person added on top are kept and
// continued. When git cannot tell, it is not adopted. Otherwise its commits go on `ticket/<id>`, and it is neither marked nor pushed to.
// Otherwise the branch is named by the key. Any other key-named branch that exists
// here or on origin without this ticket's mark belongs to a person: it is
// never adopted, and the ticket gets `ticket/<id>` instead. So it does when
// origin cannot be asked: a key-named branch marked now would be fast-forwarded
// to, and pushed onto, a person's branch of that name once origin is back.
// ---------------------------------------------------------------------------

import { makeDebugLog } from "../connectors/debug.js";
import { branchesMarkedFor, markBranch, readBranchMarks } from "./branch-marks.js";
import { gitFailureReason } from "./git-error.js";
import { commitOf, containsCommit, fetchDefaultBranch, fetchFromOrigin, isOnOrigin, isShallowClone, refsUnder } from "./origin-branches.js";
import { runSafeGit } from "./safe-git.js";
import { isBranchNameTaken, isCommitSha, isKeyedBranchName, isNameForKey, keyedBranchName, type TicketBranchNaming } from "./ticket-branch.js";

const debugLog = makeDebugLog("worktree");

/** Where the ticket starts when the recorded branch could not be fetched. */
const LOCAL_HEAD = "HEAD";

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

const withoutRemoteName = (ref: string): string => ref.slice(ref.indexOf("/") + 1);

/** Why a new branch may not have this name; null when it may. */
async function reasonNotToUse(repoRoot: string, branchName: string, localBranches: readonly string[]): Promise<string | null> {
  const isSomeoneElses = `branch ${branchName} exists and Flaio did not create it for this ticket`;
  if (isBranchNameTaken(branchName, localBranches)) return isSomeoneElses;
  const fetched = await refsUnder(repoRoot, "refs/remotes");
  if (isBranchNameTaken(branchName, fetched.map(withoutRemoteName))) return isSomeoneElses;
  return isOnOrigin(repoRoot, branchName)
    .then((isThere) => (isThere ? isSomeoneElses : null))
    .catch((err: Error) => `could not ask origin for ${branchName} (${gitFailureReason(err)})`);
}

/** Creates the branch and marks it; a branch that cannot be marked is removed again. */
async function createMarkedBranch(repoRoot: string, branchName: string, manifestKey: string, startPoint = "HEAD"): Promise<void> {
  await runSafeGit(repoRoot, ["branch", "--no-track", branchName, startPoint]);
  await markBranch(repoRoot, branchName, manifestKey).catch(async (err: Error) => {
    await runSafeGit(repoRoot, ["branch", "-D", branchName]);
    throw err;
  });
}

async function newTicketBranch(repoRoot: string, { manifestKey, naming }: TicketBranchRequest, localBranches: readonly string[]): Promise<WorktreeBranch> {
  const fallback = { branchName: idBranchName(manifestKey), exists: false };
  const keyed = keyedBranchName(naming.key, naming.title ?? "");
  if (keyed === null) return fallback;
  const reason = await reasonNotToUse(repoRoot, keyed, localBranches);
  if (reason !== null) {
    debugLog(`worktree: ${reason}; using ${fallback.branchName}`);
    return fallback;
  }
  return createMarkedBranch(repoRoot, keyed, manifestKey)
    .then(() => ({ branchName: keyed, exists: true }))
    .catch((err: Error) => {
      debugLog(`worktree: could not create ${keyed} (${gitFailureReason(err)}); using ${fallback.branchName}`);
      return fallback;
    });
}

/** The recorded branch as fetched: null when origin does not have it. Rejects when origin cannot be reached. */
async function fetchRecorded(repoRoot: string, branchName: string): Promise<string | null> {
  if (!(await isOnOrigin(repoRoot, branchName))) return null;
  return fetchFromOrigin(repoRoot, branchName);
}

/** Why the relay's pushed head does not make the fetched tip this ticket's work; null when it does. */
async function reasonNotToAdopt(repoRoot: string, tip: string, pushedHead: string): Promise<string | null> {
  if (!(await containsCommit(repoRoot, tip, pushedHead))) return `it does not contain ${pushedHead}, the last commit Flaio pushed`;
  if (await isShallowClone(repoRoot)) return `a shallow clone cannot show whether ${pushedHead} is already on the default branch`;
  const defaultBranch = await fetchDefaultBranch(repoRoot);
  if (await containsCommit(repoRoot, defaultBranch, pushedHead)) return `${pushedHead}, the last commit Flaio pushed, is already on ${defaultBranch}`;
  return null;
}

/** The fetched recorded branch as the ticket's own; null when nothing proves that a job of this ticket pushed it. */
async function adoptFetchedBranch(repoRoot: string, recorded: string, trackingRef: string, { manifestKey, naming }: TicketBranchRequest): Promise<WorktreeBranch | null> {
  const { key, pushedHead } = naming;
  if (!isKeyedBranchName(recorded) || !isNameForKey(recorded, key) || !isCommitSha(pushedHead)) return null;
  const tip = await commitOf(repoRoot, trackingRef);
  const reason = await reasonNotToAdopt(repoRoot, tip, pushedHead);
  if (reason !== null) {
    debugLog(`worktree: not adopting ${recorded} from origin: ${reason}`);
    return null;
  }
  await createMarkedBranch(repoRoot, recorded, manifestKey, tip);
  return { branchName: recorded, exists: true };
}

/**
 * The work earlier jobs of this ticket pushed from another checkout. The
 * relay's word is taken only for a name Flaio gives, and never for a branch
 * that already exists here without the ticket's mark.
 */
async function continueRecordedBranch(repoRoot: string, request: TicketBranchRequest, localBranches: readonly string[]): Promise<WorktreeBranch | null> {
  const { manifestKey, naming } = request;
  const recorded = naming.branch;
  if (!recorded || isBranchNameTaken(recorded, localBranches)) return null;
  const idBranch = idBranchName(manifestKey);
  if (recorded !== idBranch && !isKeyedBranchName(recorded)) return null;
  const startPoint = await fetchRecorded(repoRoot, recorded).catch((err: Error) => {
    debugLog(`worktree: could not fetch ${recorded} from origin (${gitFailureReason(err)}); using ${idBranch} from HEAD`);
    return LOCAL_HEAD;
  });
  if (startPoint === null) return null;
  const adopted =
    startPoint === LOCAL_HEAD
      ? null
      : await adoptFetchedBranch(repoRoot, recorded, startPoint, request).catch((err: Error) => {
          debugLog(`worktree: could not adopt ${recorded} (${gitFailureReason(err)}); using ${idBranch}`);
          return null;
        });
  if (adopted !== null) return adopted;
  return runSafeGit(repoRoot, ["branch", "--no-track", idBranch, startPoint])
    .then(() => ({ branchName: idBranch, exists: true }))
    .catch((err: Error) => {
      debugLog(`worktree: could not continue ${recorded} on ${idBranch}: ${gitFailureReason(err)}`);
      return null;
    });
}

/** The branch for the ticket's worktree. Creates and marks a key-named one; `ticket/<id>` is left to `git worktree add`. */
export async function branchForWorktree(repoRoot: string, request: TicketBranchRequest): Promise<WorktreeBranch> {
  const { manifestKey, recordedBranch } = request;
  const [localBranches, marks] = await Promise.all([refsUnder(repoRoot, "refs/heads"), readBranchMarks(repoRoot)]);
  const own = [recordedBranch, ...branchesMarkedFor(marks, manifestKey), idBranchName(manifestKey)].find(
    (branch): branch is string => branch !== null && localBranches.includes(branch),
  );
  if (own !== undefined) return { branchName: own, exists: true };
  return (await continueRecordedBranch(repoRoot, request, localBranches)) ?? newTicketBranch(repoRoot, request, localBranches);
}

/** The branch of a worktree found without a manifest entry: the one checked out when it carries the ticket's mark, else `ticket/<id>`. */
export async function branchOfFoundWorktree(repoRoot: string, worktreePath: string, manifestKey: string): Promise<string> {
  const marks = await readBranchMarks(repoRoot);
  const checkedOut = await runSafeGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"])
    .then(({ stdout }) => stdout.trim())
    .catch(() => "");
  return marks.get(checkedOut) === manifestKey ? checkedOut : idBranchName(manifestKey);
}
