// Branches as the repository's refs and `origin` know them.
import { runSafeGit, snapshotRepoConfig, trustedGitConfig, type SafeGitOptions } from "./safe-git.js";

const ORIGIN = "origin";
const REMOTE_CHECK_TIMEOUT_MS = 10_000;
const FETCH_TIMEOUT_MS = 120_000;

export async function refsUnder(repoRoot: string, namespace: string): Promise<string[]> {
  const { stdout } = await runSafeGit(repoRoot, ["for-each-ref", "--format=%(refname)", namespace]);
  return stdout
    .split("\n")
    .filter((ref) => ref !== "")
    .map((ref) => ref.slice(namespace.length + 1));
}

async function originOptions(repoRoot: string, timeoutMs: number): Promise<SafeGitOptions> {
  const [trusted, { blanks }] = await Promise.all([trustedGitConfig(), snapshotRepoConfig(repoRoot)]);
  return { auth: true, trusted, config: blanks, timeoutMs };
}

async function hasOrigin(repoRoot: string): Promise<boolean> {
  const { stdout } = await runSafeGit(repoRoot, ["remote"]);
  return stdout.split("\n").includes(ORIGIN);
}

/** Asks origin itself: the branch may be newer than the last fetch. False without an origin; rejects when it cannot be asked. */
export async function isOnOrigin(repoRoot: string, branchName: string): Promise<boolean> {
  if (!(await hasOrigin(repoRoot))) return false;
  const options = await originOptions(repoRoot, REMOTE_CHECK_TIMEOUT_MS);
  const { stdout } = await runSafeGit(repoRoot, ["ls-remote", "--heads", ORIGIN, `refs/heads/${branchName}`], options);
  return stdout.trim() !== "";
}

/** Fetches one branch, also into a single-branch clone, and answers its remote-tracking ref. */
export async function fetchFromOrigin(repoRoot: string, branchName: string): Promise<string> {
  const trackingRef = `refs/remotes/${ORIGIN}/${branchName}`;
  const options = await originOptions(repoRoot, FETCH_TIMEOUT_MS);
  await runSafeGit(repoRoot, ["fetch", "--no-tags", "--no-recurse-submodules", ORIGIN, `+refs/heads/${branchName}:${trackingRef}`], options);
  return trackingRef;
}

const DEFAULT_BRANCH_LINE = /^ref: refs\/heads\/(\S+)\tHEAD$/m;

/** The branch origin's HEAD names, asked now: refs/remotes/origin/HEAD is absent or stale in many checkouts. Rejects when origin names none. */
async function defaultBranchOfOrigin(repoRoot: string): Promise<string> {
  const options = await originOptions(repoRoot, REMOTE_CHECK_TIMEOUT_MS);
  const { stdout } = await runSafeGit(repoRoot, ["ls-remote", "--symref", ORIGIN, "HEAD"], options);
  const name = DEFAULT_BRANCH_LINE.exec(stdout)?.[1];
  if (name === undefined) throw new Error("origin names no default branch");
  return name;
}

/** Fetches origin's default branch and answers its remote-tracking ref. Rejects when it cannot be determined or fetched. */
export async function fetchDefaultBranch(repoRoot: string): Promise<string> {
  return fetchFromOrigin(repoRoot, await defaultBranchOfOrigin(repoRoot));
}

/** The commit a ref points at. Rejects when there is none. */
export async function commitOf(repoRoot: string, ref: string): Promise<string> {
  const { stdout } = await runSafeGit(repoRoot, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
  return stdout.trim();
}

/** True when history is cut off here, so that a commit not found in a branch may still be in it. */
export async function isShallowClone(repoRoot: string): Promise<boolean> {
  const { stdout } = await runSafeGit(repoRoot, ["rev-parse", "--is-shallow-repository"]);
  return stdout.trim() !== "false";
}

const NOT_AN_ANCESTOR = 1;

/** Whether git finds `sha` in the history of `tip`. Rejects when git cannot tell, also when a commit is missing here. */
export async function containsCommit(repoRoot: string, tip: string, sha: string): Promise<boolean> {
  return runSafeGit(repoRoot, ["merge-base", "--is-ancestor", sha, tip])
    .then(() => true)
    .catch((err: { code?: unknown }) => {
      if (err.code === NOT_AN_ANCESTOR) return false;
      throw err;
    });
}
