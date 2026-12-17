// ---------------------------------------------------------------------------
// Session summary fallback: five lines from git when the agent did not write
// a summary (timeout, unsupported driver, no transcript). Only facts git
// reports; nothing is claimed about the task. All git calls go through the
// hardened helper (src/relay/safe-git.ts).
// ---------------------------------------------------------------------------

import path from "node:path";
import { collectGitEvidence, type HandoffEvidence } from "../handoff/note-builder.js";
import { runSafeGit } from "../relay/safe-git.js";

const GIT_TIMEOUT_MS = 10_000;
/** Most commit subjects named in the fallback text. */
const MAX_SUBJECTS = 3;
const MAX_COMMITS_COUNTED = 200;

export interface GitFactsDeps {
  collectGit: typeof collectGitEvidence;
  /** Commit subjects (newest first) made since `sinceMs` on the current branch. */
  commitsSince: (cwd: string, sinceMs: number) => Promise<string[]>;
}

/** Subjects of the commits made since `sinceMs` (newest first). Empty outside a repository or on any git error. */
export async function commitSubjectsSince(cwd: string, sinceMs: number): Promise<string[]> {
  if (!Number.isFinite(sinceMs) || sinceMs <= 0) return [];
  try {
    const { stdout } = await runSafeGit(
      cwd,
      ["log", `--since=@${Math.floor(sinceMs / 1000)}`, "--format=%s", "--no-decorate", "-n", String(MAX_COMMITS_COUNTED)],
      { timeoutMs: GIT_TIMEOUT_MS },
    );
    return stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/** Number of commits made in `cwd` since `sinceMs`. 0 outside a repository or on any git error. */
export async function countCommitsSince(cwd: string, sinceMs: number): Promise<number> {
  return (await commitSubjectsSince(cwd, sinceMs)).length;
}

const defaultDeps: GitFactsDeps = { collectGit: collectGitEvidence, commitsSince: commitSubjectsSince };

function minutes(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  return m === 1 ? "1 minute" : `${m} minutes`;
}

function quote(subject: string): string {
  const s = subject.length > 80 ? `${subject.slice(0, 79)}…` : subject;
  return `"${s}"`;
}

/** The last line of `git diff --stat` ("3 files changed, 10 insertions(+)"), when there is one. */
function diffTotals(diffStat: string | null): string | null {
  if (!diffStat) return null;
  const last = diffStat.trim().split("\n").at(-1)?.trim() ?? "";
  return /files? changed/.test(last) ? last : null;
}

export interface GitFactsInput {
  cwd: string;
  driver: string;
  startedAt: number;
  endedAt: number;
}

/** At most five lines of git facts about the session. Never throws. */
export async function buildGitFactsSummary(input: GitFactsInput, deps: Partial<GitFactsDeps> = {}): Promise<string> {
  const d = { ...defaultDeps, ...deps };
  const where = path.basename(input.cwd) || input.cwd;
  const [git, subjects] = await Promise.all([
    d.collectGit(input.cwd).catch(() => null),
    d.commitsSince(input.cwd, input.startedAt).catch(() => [] as string[]),
  ]);

  const branch = git?.branch ? ` on branch ${git.branch}` : "";
  const worked = `The ${input.driver} agent worked in ${where}${branch} for ${minutes(input.endedAt - input.startedAt)} (no summary from the agent).`;
  if (!git?.isGitRepo) return [worked, "The directory is not a git repository."].join("\n");
  return [worked, commitsLine(subjects), workingTreeLine(git)].join("\n");
}

/** The commits of the session, naming the newest few. */
export function commitsLine(subjects: readonly string[]): string {
  if (subjects.length === 0) return "No commits during the session.";
  const named = subjects.slice(0, MAX_SUBJECTS).map(quote).join(", ");
  const more = subjects.length > MAX_SUBJECTS ? ` and ${subjects.length - MAX_SUBJECTS} more` : "";
  return `${subjects.length} commit(s): ${named}${more}.`;
}

/** Whether the working tree has uncommitted changes, with the diff totals when git gave them. */
export function workingTreeLine(git: Pick<HandoffEvidence, "dirty" | "diffStat" | "changedPaths">): string {
  if (!git.dirty) return "The working tree is clean.";
  const totals = diffTotals(git.diffStat);
  return `Uncommitted changes in ${git.changedPaths.length} path(s)${totals ? ` (${totals})` : ""}.`;
}
