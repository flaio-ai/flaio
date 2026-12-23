import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_TRUSTED_CONFIG, resetTrustedGitConfigForTests } from "../safe-git.js";
import {
  describeTicketPush,
  parsePorcelainStatus,
  prepareTicketBranch,
  publishTicketBranch,
  TicketGitError,
  type TicketBranchState,
} from "./ticket-git.js";

// Real git against temporary repositories: a bare "origin", the user's clone
// and a linked ticket worktree at <clone>/.flaio/worktrees/t1 on ticket/t1.
vi.setConfig({ testTimeout: 30_000 });

const savedEnv = { ...process.env };
beforeAll(() => {
  // Isolate from the developer's git config (signing, hooks, templates).
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = "Test";
  process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = "test@example.com";
  resetTrustedGitConfigForTests(EMPTY_TRUSTED_CONFIG);
});
afterAll(() => {
  process.env = savedEnv;
});

function g(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

const BRANCH = "ticket/t1";

interface Fixture {
  tmp: string;
  bare: string;
  clone: string;
  wt: string;
  /** A second clone standing in for "someone else" (or CI) pushing to origin. */
  other: string;
}

let fx: Fixture;

function commit(cwd: string, file: string, content: string, message: string): string {
  fs.writeFileSync(path.join(cwd, file), content);
  g(cwd, "add", "--", file);
  g(cwd, "commit", "-q", "-m", message);
  return g(cwd, "rev-parse", "HEAD");
}

function remoteSha(branch = BRANCH): string | null {
  try {
    return g(fx.bare, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
  } catch {
    return null;
  }
}

beforeEach(() => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flaio-ticket-git-")));
  const bare = path.join(tmp, "origin.git");
  const seed = path.join(tmp, "seed");
  fs.mkdirSync(seed);
  g(tmp, "init", "-q", "--bare", "-b", "main", bare);
  g(seed, "init", "-q", "-b", "main");
  commit(seed, "README.md", "hello\n", "init");
  g(seed, "push", "-q", bare, "main");
  const clone = path.join(tmp, "clone");
  g(tmp, "clone", "-q", bare, clone);
  const wt = path.join(clone, ".flaio", "worktrees", "t1");
  g(clone, "worktree", "add", "-q", "-b", BRANCH, wt);
  const other = path.join(tmp, "other");
  g(tmp, "clone", "-q", bare, other);
  fx = { tmp, bare, clone, wt, other };
});

afterEach(() => {
  fs.rmSync(fx.tmp, { recursive: true, force: true });
});

const prepare = (wt = fx.wt, branch = BRANCH) => prepareTicketBranch(wt, branch, { trusted: EMPTY_TRUSTED_CONFIG });

/** "Someone else" pushes a commit to the ticket branch on origin. */
function pushFromOther(file: string, content: string): string {
  g(fx.other, "fetch", "-q", "origin");
  try {
    g(fx.other, "checkout", "-q", "-B", BRANCH, `origin/${BRANCH}`);
  } catch {
    g(fx.other, "checkout", "-q", "-B", BRANCH);
  }
  const sha = commit(fx.other, file, content, `other: ${file}`);
  g(fx.other, "push", "-q", "origin", BRANCH);
  return sha;
}

async function expectTicketGitError(p: Promise<unknown>, code: string): Promise<TicketGitError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(TicketGitError);
  expect((err as TicketGitError).code).toBe(code);
  return err as TicketGitError;
}

describe("prepareTicketBranch", () => {
  it("pins the worktree's admin dir and reports a branch that is not on origin yet", async () => {
    const state = await prepare();
    expect(state).toMatchObject({ worktreePath: fx.wt, branch: BRANCH, remote: "origin", sync: "remote_branch_absent" });
    expect(state.gitDir).toBe(path.join(fx.clone, ".git", "worktrees", "t1"));
    expect(state.repoConfig.sensitive.some((e) => e.startsWith("remote.origin.url="))).toBe(true);
  });

  it("is up to date when origin has the same commit", async () => {
    g(fx.wt, "push", "-q", "origin", BRANCH);
    expect((await prepare()).sync).toBe("up_to_date");
  });

  it("fast-forwards a reused worktree that is behind origin and keeps untracked work", async () => {
    g(fx.wt, "push", "-q", "origin", BRANCH);
    const remote = pushFromOther("ci.txt", "from ci\n");
    fs.writeFileSync(path.join(fx.wt, "scratch.txt"), "mine\n");

    expect((await prepare()).sync).toBe("fast_forwarded");
    expect(g(fx.wt, "rev-parse", "HEAD")).toBe(remote);
    expect(fs.readFileSync(path.join(fx.wt, "ci.txt"), "utf-8")).toBe("from ci\n");
    expect(fs.readFileSync(path.join(fx.wt, "scratch.txt"), "utf-8")).toBe("mine\n");
  });

  it("fails instead of overwriting uncommitted work that is in the way of the fast-forward", async () => {
    g(fx.wt, "push", "-q", "origin", BRANCH);
    pushFromOther("README.md", "theirs\n");
    fs.writeFileSync(path.join(fx.wt, "README.md"), "mine, uncommitted\n");
    const before = g(fx.wt, "rev-parse", "HEAD");

    const err = await expectTicketGitError(prepare(), "fast_forward_failed");
    expect(err.message).toContain("could not be fast-forwarded");
    expect(g(fx.wt, "rev-parse", "HEAD")).toBe(before);
    expect(fs.readFileSync(path.join(fx.wt, "README.md"), "utf-8")).toBe("mine, uncommitted\n");
  });

  it("keeps local commits that origin does not have yet", async () => {
    g(fx.wt, "push", "-q", "origin", BRANCH);
    const local = commit(fx.wt, "a.txt", "a\n", "local work");
    expect((await prepare()).sync).toBe("local_ahead");
    expect(g(fx.wt, "rev-parse", "HEAD")).toBe(local);
  });

  it("fails clearly when the branch has diverged, and changes nothing", async () => {
    g(fx.wt, "push", "-q", "origin", BRANCH);
    const remote = pushFromOther("theirs.txt", "theirs\n");
    const local = commit(fx.wt, "mine.txt", "mine\n", "local work");

    const err = await expectTicketGitError(prepare(), "diverged");
    expect(err.message).toContain(`${BRANCH} has diverged from origin/${BRANCH}`);
    expect(err.message).toContain("1 local commit(s) not on origin, 1 commit(s) on origin not local");
    expect(g(fx.wt, "rev-parse", "HEAD")).toBe(local);
    expect(remoteSha()).toBe(remote);
    expect(fs.existsSync(path.join(fx.wt, "mine.txt"))).toBe(true);
  });

  it("runs on the local branch when there is no origin or it cannot be reached", async () => {
    g(fx.clone, "remote", "set-url", "origin", path.join(fx.tmp, "gone.git"));
    expect((await prepare()).sync).toBe("fetch_failed");
    g(fx.clone, "remote", "remove", "origin");
    expect((await prepare()).sync).toBe("no_remote");
  });

  it("refuses a worktree that is not on the ticket branch, an invalid branch name and a non-repository", async () => {
    g(fx.wt, "checkout", "-q", "--detach");
    const err = await expectTicketGitError(prepare(), "wrong_branch");
    expect(err.message).toContain("a detached HEAD");
    await expectTicketGitError(prepare(fx.wt, "--upload-pack=evil"), "invalid_branch");
    await expectTicketGitError(prepare(fx.tmp), "not_a_worktree");
  });
});

describe("publishTicketBranch", () => {
  let state: TicketBranchState;
  beforeEach(async () => {
    state = await prepare();
  });

  it("pushes the agent's commits and returns the head that is now on origin", async () => {
    commit(fx.wt, "a.txt", "a\n", "one");
    const head = commit(fx.wt, "b.txt", "b\n", "two");

    const result = await publishTicketBranch(state);
    expect(result).toEqual({ branch: BRANCH, remote: "origin", outcome: "pushed", headSha: head, commitCount: 2, untracked: [] });
    expect(remoteSha()).toBe(head);
    expect(describeTicketPush(result)).toBe(`Pushed 2 commit(s) to origin/${BRANCH} (${head.slice(0, 12)}).`);
  });

  it("pushes follow-up commits onto a branch that is already on origin", async () => {
    commit(fx.wt, "a.txt", "a\n", "one");
    await publishTicketBranch(state);
    const head = commit(fx.wt, "a.txt", "a2\n", "fix");
    const result = await publishTicketBranch(await prepare());
    expect(result).toMatchObject({ outcome: "pushed", headSha: head, commitCount: 1 });
    expect(remoteSha()).toBe(head);
  });

  it("reports no new commits when origin already has the branch tip", async () => {
    const head = commit(fx.wt, "a.txt", "a\n", "one");
    await publishTicketBranch(state);
    const again = await publishTicketBranch(state);
    expect(again).toMatchObject({ outcome: "up_to_date", headSha: head, commitCount: 0 });
    expect(describeTicketPush(again)).toContain("No new commits to push");
  });

  it("reports the commit when the agent pushed its own work during the job", async () => {
    const head = commit(fx.wt, "a.txt", "a\n", "one");
    g(fx.wt, "push", "-q", "-u", "origin", BRANCH);
    expect(await publishTicketBranch(state)).toMatchObject({ outcome: "up_to_date", headSha: head });
  });

  it("reports the commit an earlier job pushed when this one adds none", async () => {
    const head = commit(fx.wt, "a.txt", "a\n", "one");
    await publishTicketBranch(state);
    expect(await publishTicketBranch(await prepare())).toMatchObject({ outcome: "up_to_date", headSha: head });
  });

  it("reports no commit when a person pushed the name at the commit the ticket started from", async () => {
    g(fx.other, "push", "-q", "origin", `main:refs/heads/${BRANCH}`);
    const duringJob = await publishTicketBranch(state);
    expect(duringJob).toMatchObject({ outcome: "up_to_date", headSha: null, commitCount: 0 });
    expect(describeTicketPush(duringJob)).toBe(`No new commits to push: origin/${BRANCH} has no commit of its own.`);
    expect(await publishTicketBranch(await prepare())).toMatchObject({ outcome: "up_to_date", headSha: null });
  });

  it("does not push a branch that has no commit origin lacks", async () => {
    const result = await publishTicketBranch(state);
    expect(result).toMatchObject({ outcome: "no_commits", headSha: null, commitCount: 0 });
    expect(remoteSha()).toBeNull();
    expect(describeTicketPush(result)).toContain("the branch was not pushed");
  });

  it("fails without pushing when tracked files have uncommitted changes (staged or not)", async () => {
    commit(fx.wt, "a.txt", "a\n", "one");
    fs.writeFileSync(path.join(fx.wt, "a.txt"), "edited, not committed\n");
    const err = await expectTicketGitError(publishTicketBranch(state), "uncommitted_changes");
    expect(err.message).toContain("a.txt");
    expect(err.message).toContain("nothing was pushed");
    expect(remoteSha()).toBeNull();

    g(fx.wt, "checkout", "-q", "--", "a.txt");
    fs.writeFileSync(path.join(fx.wt, "new.txt"), "staged only\n");
    g(fx.wt, "add", "--", "new.txt");
    await expectTicketGitError(publishTicketBranch(state), "uncommitted_changes");
    expect(remoteSha()).toBeNull();
  });

  it("leaves untracked files alone and lists them", async () => {
    const head = commit(fx.wt, "a.txt", "a\n", "one");
    fs.writeFileSync(path.join(fx.wt, "notes.tmp"), "scratch\n");
    const result = await publishTicketBranch(state);
    expect(result).toMatchObject({ outcome: "pushed", headSha: head, untracked: ["notes.tmp"] });
    expect(fs.existsSync(path.join(fx.wt, "notes.tmp"))).toBe(true);
    expect(g(fx.bare, "ls-tree", "-r", "--name-only", head)).not.toContain("notes.tmp");
    expect(describeTicketPush(result)).toContain("1 untracked file(s) were left in the worktree and not pushed: notes.tmp.");
  });

  it("never force-pushes: a branch that moved on origin fails the push and origin keeps its commit", async () => {
    commit(fx.wt, "a.txt", "a\n", "one");
    await publishTicketBranch(state);
    const theirs = pushFromOther("theirs.txt", "theirs\n");
    commit(fx.wt, "mine.txt", "mine\n", "local work");

    const err = await expectTicketGitError(publishTicketBranch(state), "push_rejected");
    expect(err.message).toContain(`Push to origin ${BRANCH} failed`);
    expect(err.message).toContain("nothing was force-pushed");
    expect(remoteSha()).toBe(theirs);
  });

  it("fails when there is no origin or it cannot be reached", async () => {
    commit(fx.wt, "a.txt", "a\n", "one");
    const noRemote = fs.mkdtempSync(path.join(fx.tmp, "local-"));
    g(noRemote, "init", "-q", "-b", BRANCH);
    commit(noRemote, "a.txt", "a\n", "one");
    const err = await expectTicketGitError(publishTicketBranch(await prepare(noRemote)), "no_remote");
    expect(err.message).toContain("no remote named origin");

    fs.renameSync(fx.bare, `${fx.bare}.gone`);
    await expectTicketGitError(publishTicketBranch(state), "remote_unreachable");
  });

  it("refuses to push when the repository's remote changed while the agent ran", async () => {
    commit(fx.wt, "a.txt", "a\n", "one");
    const evil = path.join(fx.tmp, "evil.git");
    g(fx.tmp, "init", "-q", "--bare", evil);
    g(fx.wt, "remote", "set-url", "origin", evil);

    const err = await expectTicketGitError(publishTicketBranch(state), "config_tampered");
    expect(err.message).toContain("remote.origin.url");
    expect(remoteSha()).toBeNull();
    expect(g(evil, "for-each-ref")).toBe("");
  });

  it("does not run the repository's hooks and refuses a worktree moved off the ticket branch", async () => {
    const marker = path.join(fx.tmp, "hook-ran");
    const hooks = path.join(fx.clone, ".git", "hooks");
    fs.mkdirSync(hooks, { recursive: true });
    fs.writeFileSync(path.join(hooks, "pre-push"), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
    const head = commit(fx.wt, "a.txt", "a\n", "one");
    expect((await publishTicketBranch(state)).headSha).toBe(head);
    expect(fs.existsSync(marker)).toBe(false);

    g(fx.wt, "checkout", "-q", "-b", "elsewhere");
    commit(fx.wt, "b.txt", "b\n", "on another branch");
    await expectTicketGitError(publishTicketBranch(state), "wrong_branch");
    expect(remoteSha()).toBe(head);
    expect(remoteSha("elsewhere")).toBeNull();
  });

  it("stops before pushing when the job was cancelled", async () => {
    commit(fx.wt, "a.txt", "a\n", "one");
    const abort = new AbortController();
    abort.abort();
    await expectTicketGitError(publishTicketBranch(state, { signal: abort.signal }), "cancelled");
    expect(remoteSha()).toBeNull();
  });
});

describe("parsePorcelainStatus", () => {
  it("separates tracked changes from untracked files and skips rename sources", () => {
    const out = [" M src/a.ts", "R  new name.ts", "old name.ts", "?? notes.tmp", "A  added.ts", "!! ignored.log", ""].join("\0");
    expect(parsePorcelainStatus(out)).toEqual({
      tracked: ["src/a.ts", "new name.ts", "added.ts"],
      untracked: ["notes.tmp"],
    });
    expect(parsePorcelainStatus("")).toEqual({ tracked: [], untracked: [] });
  });
});
