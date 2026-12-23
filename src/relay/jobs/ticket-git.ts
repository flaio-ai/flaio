// ---------------------------------------------------------------------------
// Git for ticket jobs: sync the ticket branch before the agent starts and
// push it after the agent finished a code-changing phase.
//
// The agent commits; Flaio pushes (the agent may push its own branch early,
// see ticket-permissions.ts). Flaio never commits for a ticket job, never
// force-pushes and never opens a pull request (the platform does that from
// the pushed head). Every git call goes through runSafeGit (./safe-git.ts):
// hooks, pagers, filters and credential helpers of the repository are off,
// credentials only reach ls-remote / fetch / push, and the worktree's admin
// dir and the repository's security-relevant config are pinned before the
// agent runs (a changed remote or helper is refused at push time).
//
//   prepareTicketBranch  before the agent: fetch origin/<branch>, fast-forward
//                        when the local branch is only behind, fail when it
//                        has diverged. Local commits are never discarded.
//   publishTicketBranch  after complete_phase(success): push the branch tip to
//                        origin (plain push, by sha).
//
// Uncommitted work (documented behaviour):
//   - changes to tracked files fail the job and nothing is pushed: a "success"
//     whose fix is not in a commit would never reach the remote;
//   - untracked files are left alone and listed in the result (build output
//     and scratch files are common and not a reason to fail).
// ---------------------------------------------------------------------------

import { makeDebugLog } from "../../connectors/debug.js";
import { gitErrorMessage, isSafeBranchName } from "../pr-checkout.js";
import {
  changedSensitiveKeys,
  EMPTY_TRUSTED_CONFIG,
  runSafeGit,
  snapshotRepoConfig,
  trustedGitConfig,
  type RepoConfigSnapshot,
  type SafeGitOptions,
  type TrustedGitConfig,
} from "../safe-git.js";

const debugLog = makeDebugLog("jobs");

/** The remote a ticket branch is pushed to. */
export const TICKET_REMOTE = "origin";

export type TicketGitErrorCode =
  | "invalid_branch"
  | "not_a_worktree"
  | "wrong_branch"
  | "diverged"
  | "fast_forward_failed"
  | "config_tampered"
  | "uncommitted_changes"
  | "no_remote"
  | "remote_unreachable"
  | "push_rejected"
  | "cancelled";

/** A ticket git failure with a message meant for the user (sent as cli_job_failed.error). */
export class TicketGitError extends Error {
  constructor(
    readonly code: TicketGitErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TicketGitError";
  }
}

/** How the local ticket branch related to origin when the job started. */
export type TicketBranchSync =
  /** The repository has no `origin` remote. */
  | "no_remote"
  /** origin could not be reached (offline, auth); the job runs on the local branch. */
  | "fetch_failed"
  /** The branch is not on origin yet (first push still to come). */
  | "remote_branch_absent"
  | "up_to_date"
  /** The local branch was behind and has been fast-forwarded. */
  | "fast_forwarded"
  /** Local commits not on origin yet (kept). */
  | "local_ahead";

/** Pinned before the agent runs; publishTicketBranch needs it. */
export interface TicketBranchState {
  worktreePath: string;
  branch: string;
  remote: string;
  /** Absolute admin dir of the worktree (git runs with GIT_DIR=this afterwards, never the worktree's `.git` file). */
  gitDir: string;
  /** Security-relevant repository config before the agent ran. */
  repoConfig: RepoConfigSnapshot;
  /** User-level git settings (identity, credential helpers) snapshotted before any agent ran. */
  trusted: TrustedGitConfig;
  sync: TicketBranchSync;
}

export interface PrepareTicketBranchOptions {
  fetchTimeoutMs?: number;
  /** Tests: skip reading the user's global git config. */
  trusted?: TrustedGitConfig;
}

export interface PublishTicketBranchOptions {
  pushTimeoutMs?: number;
  /** Abort (cancel): stops before the push, or kills an in-flight push. */
  signal?: AbortSignal;
}

export interface TicketPushResult {
  branch: string;
  remote: string;
  /**
   * - pushed: new commits were pushed;
   * - up_to_date: origin already has the branch at the local tip (no new commits);
   * - no_commits: the branch is not on origin and has no commit origin lacks, so nothing was pushed.
   */
  outcome: "pushed" | "up_to_date" | "no_commits";
  /**
   * The ticket's commit that is on origin after this call. Null when the
   * branch is not there, or when origin already had it without a commit of its
   * own: that is a name someone pushed, not this ticket's work.
   */
  headSha: string | null;
  /** Commits pushed by this call (null when it could not be counted). */
  commitCount: number | null;
  /** Untracked files left in the worktree (not pushed), bounded. */
  untracked: string[];
}

/** The git side of ticket jobs as the job runner sees it (a seam for tests). */
export interface TicketGitOps {
  prepare(worktreePath: string, branch: string): Promise<TicketBranchState>;
  publish(state: TicketBranchState, opts?: PublishTicketBranchOptions): Promise<TicketPushResult>;
}

const UNTRACKED_LIST_MAX = 20;
const SHA_RE = /^[0-9a-f]{40,64}$/i;

function wtGit(state: Pick<TicketBranchState, "gitDir" | "worktreePath" | "repoConfig" | "trusted">, extra: Omit<SafeGitOptions, "gitDir" | "workTree" | "trusted"> = {}): SafeGitOptions {
  return {
    ...extra,
    gitDir: state.gitDir,
    workTree: state.worktreePath,
    config: [...state.repoConfig.blanks, ...(extra.config ?? [])],
    trusted: state.trusted,
  };
}

async function revParse(state: TicketBranchState, rev: string): Promise<string | null> {
  try {
    const sha = (await runSafeGit(state.worktreePath, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], wtGit(state))).stdout.trim();
    return SHA_RE.test(sha) ? sha.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** `git merge-base --is-ancestor`: exit code 1 means "no", anything else is an error. */
async function isAncestor(state: TicketBranchState, ancestor: string, descendant: string): Promise<boolean> {
  try {
    await runSafeGit(state.worktreePath, ["merge-base", "--is-ancestor", ancestor, descendant], wtGit(state));
    return true;
  } catch (err) {
    if ((err as { code?: unknown }).code === 1) return false;
    throw err;
  }
}

async function countCommits(state: TicketBranchState, args: string[]): Promise<number | null> {
  try {
    const n = Number((await runSafeGit(state.worktreePath, ["rev-list", "--count", ...args], wtGit(state))).stdout.trim());
    return Number.isSafeInteger(n) ? n : null;
  } catch {
    return null;
  }
}

/**
 * Whether the tip has commits that no other branch of the remote has, as far
 * as fetched here. The agent may push the branch itself during the job, so a
 * tip that is already on the remote can still be this job's work.
 */
async function hasOwnCommits(state: TicketBranchState, tip: string): Promise<boolean> {
  const count = await countCommits(state, [tip, "--not", `--exclude=${state.remote}/${state.branch}`, `--remotes=${state.remote}`]);
  return count !== null && count > 0;
}

/** Fail unless the worktree has the ticket branch checked out. */
async function assertOnBranch(state: TicketBranchState): Promise<void> {
  let head = "";
  try {
    head = (await runSafeGit(state.worktreePath, ["symbolic-ref", "--quiet", "HEAD"], wtGit(state))).stdout.trim();
  } catch {
    // Detached HEAD: reported below.
  }
  if (head !== `refs/heads/${state.branch}`) {
    const where = head ? head.replace(/^refs\/heads\//, "") : "a detached HEAD";
    throw new TicketGitError(
      "wrong_branch",
      `The ticket worktree ${state.worktreePath} is on ${where}, not on the ticket branch ${state.branch}; nothing was fetched or pushed.`,
    );
  }
}

async function hasRemote(state: TicketBranchState): Promise<boolean> {
  try {
    const url = (await runSafeGit(state.worktreePath, ["config", "--get", `remote.${state.remote}.url`], wtGit(state))).stdout.trim();
    return url.length > 0;
  } catch {
    return false;
  }
}

/** Tip of the branch on the remote: a sha, or null when the branch is not there. Throws when the remote cannot be asked. */
async function remoteBranchSha(state: TicketBranchState, timeoutMs: number, signal?: AbortSignal): Promise<string | null> {
  const out = await runSafeGit(
    state.worktreePath,
    ["ls-remote", "--heads", state.remote, `refs/heads/${state.branch}`],
    wtGit(state, { auth: true, timeoutMs, signal }),
  );
  for (const line of out.stdout.split("\n")) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (ref === `refs/heads/${state.branch}` && sha && SHA_RE.test(sha)) return sha.toLowerCase();
  }
  return null;
}

/**
 * Before the agent starts in a ticket worktree: pin its admin dir and config,
 * then bring the ticket branch up to date with origin.
 *
 * - no `origin`, or origin unreachable: the job runs on the local branch
 *   (`sync` says so); the push after the phase fails clearly if it matters;
 * - branch not on origin: nothing to do;
 * - local behind origin: fast-forward (uncommitted work is kept; when it is in
 *   the way the job fails);
 * - local ahead of origin: kept as is;
 * - diverged: the job fails. Nothing is reset, rebased or merged.
 */
export async function prepareTicketBranch(
  worktreePath: string,
  branch: string,
  opts: PrepareTicketBranchOptions = {},
): Promise<TicketBranchState> {
  if (!isSafeBranchName(branch)) {
    throw new TicketGitError("invalid_branch", "The ticket branch name is not a valid branch name; nothing was fetched.");
  }
  const trusted = opts.trusted ?? (await trustedGitConfig().catch(() => EMPTY_TRUSTED_CONFIG));
  let gitDir: string;
  try {
    gitDir = (await runSafeGit(worktreePath, ["rev-parse", "--absolute-git-dir"], { trusted })).stdout.trim();
  } catch (err) {
    throw new TicketGitError("not_a_worktree", `The ticket worktree ${worktreePath} is not a usable git checkout: ${gitErrorMessage(err, 300)}`);
  }
  const repoConfig = await snapshotRepoConfig(worktreePath, { gitDir, workTree: worktreePath });
  const state: TicketBranchState = { worktreePath, branch, remote: TICKET_REMOTE, gitDir, repoConfig, trusted, sync: "no_remote" };
  await assertOnBranch(state);

  if (!(await hasRemote(state))) {
    debugLog(`jobs: ${worktreePath} has no ${state.remote} remote; ticket branch ${branch} not fetched`);
    return state;
  }

  const timeoutMs = opts.fetchTimeoutMs ?? 120_000;
  let remoteSha: string | null;
  try {
    remoteSha = await remoteBranchSha(state, Math.min(timeoutMs, 60_000));
    if (remoteSha) {
      await runSafeGit(
        worktreePath,
        ["fetch", "--no-tags", "--no-recurse-submodules", state.remote, `+refs/heads/${branch}:refs/remotes/${state.remote}/${branch}`],
        wtGit(state, { auth: true, timeoutMs }),
      );
    }
  } catch (err) {
    debugLog(`jobs: fetching ${state.remote} ${branch} failed (job continues on the local branch): ${gitErrorMessage(err, 300)}`);
    state.sync = "fetch_failed";
    return state;
  }
  if (!remoteSha) {
    state.sync = "remote_branch_absent";
    return state;
  }

  const tracking = `refs/remotes/${state.remote}/${branch}`;
  const local = await revParse(state, `refs/heads/${branch}`);
  const remote = await revParse(state, tracking);
  if (!local || !remote) {
    state.sync = "fetch_failed";
    return state;
  }
  if (local === remote) {
    state.sync = "up_to_date";
  } else if (await isAncestor(state, remote, local)) {
    state.sync = "local_ahead";
  } else if (await isAncestor(state, local, remote)) {
    try {
      await runSafeGit(worktreePath, ["merge", "--ff-only", "--no-stat", tracking], wtGit(state, { timeoutMs: 120_000 }));
    } catch (err) {
      throw new TicketGitError(
        "fast_forward_failed",
        `The ticket branch ${branch} is behind ${state.remote} and could not be fast-forwarded (uncommitted changes in the way?): ${gitErrorMessage(err, 600)}`,
      );
    }
    state.sync = "fast_forwarded";
    debugLog(`jobs: fast-forwarded ${branch} in ${worktreePath} to ${remote}`);
  } else {
    const ahead = await countCommits(state, [`${remote}..${local}`]);
    const behind = await countCommits(state, [`${local}..${remote}`]);
    throw new TicketGitError(
      "diverged",
      `The ticket branch ${branch} has diverged from ${state.remote}/${branch}` +
        (ahead !== null && behind !== null ? ` (${ahead} local commit(s) not on ${state.remote}, ${behind} commit(s) on ${state.remote} not local)` : "") +
        `. Nothing was changed. Reconcile the branch in ${worktreePath} (rebase or merge), then start the job again.`,
    );
  }
  return state;
}

/** Parse `git status --porcelain=v1 -z` into tracked changes and untracked paths. */
export function parsePorcelainStatus(stdout: string): { tracked: string[]; untracked: string[] } {
  const tracked: string[] = [];
  const untracked: string[] = [];
  const records = stdout.split("\0");
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    const file = rec.slice(3);
    if (xy === "??") untracked.push(file);
    else if (xy !== "!!") tracked.push(file);
    // A rename / copy record is followed by its source path.
    if (xy[0] === "R" || xy[0] === "C") i++;
  }
  return { tracked, untracked };
}

function listPaths(paths: string[], max = 10): string {
  return paths.slice(0, max).map((p) => p.slice(0, 160)).join(", ") + (paths.length > max ? ` (+${paths.length - max} more)` : "");
}

/**
 * After the agent reported a successful code-changing phase: push the ticket
 * branch tip to origin. Plain push by sha (never HEAD, never "+", no force).
 * Throws TicketGitError when nothing may or could be pushed; see the file
 * header for uncommitted work.
 */
export async function publishTicketBranch(state: TicketBranchState, opts: PublishTicketBranchOptions = {}): Promise<TicketPushResult> {
  const { branch, remote, worktreePath } = state;
  const aborted = () => {
    if (opts.signal?.aborted) throw new TicketGitError("cancelled", "The job was cancelled before pushing; nothing was pushed.");
  };
  aborted();

  const now = await snapshotRepoConfig(worktreePath, { gitDir: state.gitDir, workTree: worktreePath });
  const changed = changedSensitiveKeys(state.repoConfig, now);
  if (changed.length) {
    throw new TicketGitError(
      "config_tampered",
      `The repository's git config changed while the agent ran (${changed.slice(0, 10).join(", ")}); nothing was pushed.`,
    );
  }
  await assertOnBranch(state);
  const local = await revParse(state, `refs/heads/${branch}`);
  if (!local) throw new TicketGitError("wrong_branch", `The ticket branch ${branch} has no commit; nothing was pushed.`);

  let status: { tracked: string[]; untracked: string[] };
  try {
    const out = await runSafeGit(worktreePath, ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignore-submodules=all"], wtGit(state));
    status = parsePorcelainStatus(out.stdout);
  } catch (err) {
    throw new TicketGitError("not_a_worktree", `Reading the state of ${worktreePath} failed: ${gitErrorMessage(err, 300)}`);
  }
  if (status.tracked.length) {
    throw new TicketGitError(
      "uncommitted_changes",
      `The agent reported success but left uncommitted changes to ${status.tracked.length} tracked file(s) on ${branch}: ${listPaths(status.tracked)}. ` +
        "Flaio only pushes commits and does not commit for the agent, so nothing was pushed.",
    );
  }
  const untracked = status.untracked.slice(0, UNTRACKED_LIST_MAX);

  if (!(await hasRemote(state))) {
    throw new TicketGitError("no_remote", `The repository has no remote named ${remote}, so the ticket branch ${branch} could not be pushed.`);
  }
  aborted();

  let remoteSha: string | null;
  try {
    remoteSha = await remoteBranchSha(state, 60_000, opts.signal);
  } catch (err) {
    aborted();
    throw new TicketGitError("remote_unreachable", `Could not reach ${remote} to push ${branch}: ${gitErrorMessage(err)}`);
  }

  if (remoteSha === local) {
    return { branch, remote, outcome: "up_to_date", headSha: (await hasOwnCommits(state, local)) ? local : null, commitCount: 0, untracked };
  }
  let commitCount: number | null;
  if (remoteSha) {
    // Unknown locally (never fetched) = someone else pushed: the push below is rejected.
    commitCount = (await revParse(state, remoteSha)) ? await countCommits(state, [`${remoteSha}..${local}`]) : null;
  } else {
    // First push: count what origin does not have at all.
    commitCount = await countCommits(state, [local, "--not", `--remotes=${remote}`]);
    if (commitCount === 0) {
      return { branch, remote, outcome: "no_commits", headSha: null, commitCount: 0, untracked };
    }
  }
  aborted();

  try {
    await runSafeGit(
      worktreePath,
      ["push", "--no-verify", "--porcelain", "--no-recurse-submodules", remote, `${local}:refs/heads/${branch}`],
      wtGit(state, { auth: true, timeoutMs: opts.pushTimeoutMs ?? 180_000, signal: opts.signal }),
    );
  } catch (err) {
    if (opts.signal?.aborted) throw new TicketGitError("cancelled", `The job was cancelled while pushing ${branch}.`);
    throw new TicketGitError(
      "push_rejected",
      `Push to ${remote} ${branch} failed: ${gitErrorMessage(err)}. The commits are still on the local branch ${branch} in ${worktreePath}; nothing was force-pushed.`,
    );
  }
  debugLog(`jobs: pushed ${local} to ${remote} ${branch}`);
  return { branch, remote, outcome: "pushed", headSha: local, commitCount, untracked };
}

/** One line for the phase summary and the progress note. */
export function describeTicketPush(result: TicketPushResult): string {
  const target = `${result.remote}/${result.branch}`;
  const short = result.headSha?.slice(0, 12);
  let line: string;
  if (result.outcome === "pushed") {
    line = `Pushed ${result.commitCount ?? "new"} commit(s) to ${target} (${short}).`;
  } else if (result.outcome === "up_to_date") {
    line = short ? `No new commits to push: ${target} is already at ${short}.` : `No new commits to push: ${target} has no commit of its own.`;
  } else {
    line = `No new commits to push: ${result.branch} has no commit that ${result.remote} lacks, so the branch was not pushed.`;
  }
  if (result.untracked.length) {
    line += ` ${result.untracked.length}${result.untracked.length >= UNTRACKED_LIST_MAX ? "+" : ""} untracked file(s) were left in the worktree and not pushed: ${listPaths(result.untracked, 5)}.`;
  }
  return line;
}

/** The real git operations (wired by the relay client for local runners). */
export const flaioTicketGit: TicketGitOps = {
  prepare: (worktreePath, branch) => prepareTicketBranch(worktreePath, branch),
  publish: (state, opts) => publishTicketBranch(state, opts),
};
