// ---------------------------------------------------------------------------
// Flaio's mark on the key-named branches it creates.
//
// "PAY-12-fix-login" is also what people call their own branches, and a
// repository can commit a worktree manifest that names any branch. So the name
// proves nothing: a key-named branch is Flaio's only when the repository's
// .git/config says `branch.<name>.flaioTicket = <manifest key of the ticket>`.
// No commit, clone or checkout can write that file. Includes are not followed
// (a config may include a committed file), and `git branch -D` removes the
// mark with the branch. Linked worktrees share this config, also with
// extensions.worktreeConfig.
// ---------------------------------------------------------------------------

import { parseConfigList, runSafeGit } from "./safe-git.js";
import { isKeyedBranchName } from "./ticket-branch.js";

/** Manifest key of the ticket each marked branch belongs to, by branch name. */
export type BranchMarks = ReadonlyMap<string, string>;

export const NO_BRANCH_MARKS: BranchMarks = new Map();

const MARK_NAME = "flaioTicket";
const MARK_KEYS_PATTERN = "^branch\\..*\\.flaioticket$";
const MARK_KEY_RE = /^branch\.(.+)\.flaioticket$/;
const NO_MATCH_EXIT_CODE = 1;

/** Marks in the output of `git config -z --get-regexp`; branches Flaio cannot have named are left out. */
export function parseBranchMarks(stdout: string): BranchMarks {
  const marks = parseConfigList(stdout).map(([key, value]): [string, string] => [MARK_KEY_RE.exec(key)?.[1] ?? "", value]);
  return new Map(marks.filter(([branch]) => isKeyedBranchName(branch)));
}

/** The repository's marks. Rejects when git cannot read its config. */
export async function readBranchMarks(repoRoot: string): Promise<BranchMarks> {
  return runSafeGit(repoRoot, ["config", "--local", "--no-includes", "-z", "--get-regexp", MARK_KEYS_PATTERN])
    .then(({ stdout }) => parseBranchMarks(stdout))
    .catch((err: { code?: unknown }) => {
      if (err.code === NO_MATCH_EXIT_CODE) return NO_BRANCH_MARKS;
      throw err;
    });
}

/** Mark a branch Flaio just created as the ticket's. */
export async function markBranch(repoRoot: string, branchName: string, manifestKey: string): Promise<void> {
  if (!isKeyedBranchName(branchName)) throw new Error(`Refusing to mark ${branchName}: not a key-named branch`);
  await runSafeGit(repoRoot, ["config", "--local", "--replace-all", `branch.${branchName}.${MARK_NAME}`, manifestKey]);
}

/** The branches marked as this ticket's. */
export const branchesMarkedFor = (marks: BranchMarks, manifestKey: string): string[] =>
  [...marks].filter(([, owner]) => owner === manifestKey).map(([branch]) => branch);
