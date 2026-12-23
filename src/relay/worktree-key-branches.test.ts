// Key-named ticket branches against real repositories: created and marked,
// kept, trusted only with the mark, and never a person's.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readBranchMarks } from "./branch-marks.js";
import { prepareTicketBranch, publishTicketBranch } from "./jobs/ticket-git.js";
import { ticketAgentPermissions } from "./jobs/ticket-permissions.js";
import { EMPTY_TRUSTED_CONFIG, resetTrustedGitConfigForTests } from "./safe-git.js";
import { createWorktree, pruneStaleEntries, removeWorktree } from "./worktree-manager.js";
import { readManifest, trustedManifest, type WorktreeEntry } from "./worktree-manifest.js";

vi.setConfig({ testTimeout: 30_000 });

const savedEnv = { ...process.env };
let root: string;
let repo: string;

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const branches = (): string[] => git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");
const worktree = (key: string): string => path.join(repo, ".flaio", "worktrees", key);
const manifestFile = (): string => path.join(repo, ".flaio", "worktrees", "manifest.json");
const headOf = (cwd: string): string => git(cwd, "symbolic-ref", "--short", "HEAD");
const markOf = (branch: string): string => git(repo, "config", "--local", "--default", "", "--get", `branch.${branch}.flaioTicket`);
const entry = (key: string, branchName: string): WorktreeEntry => ({ ticketId: key, branchName, worktreePath: worktree(key), projectCwd: repo, createdAt: 1 });

function commit(cwd: string, file: string): string {
  fs.writeFileSync(path.join(cwd, file), file);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", file);
  return git(cwd, "rev-parse", "HEAD");
}

function plantManifest(worktrees: Record<string, WorktreeEntry>): void {
  fs.mkdirSync(path.dirname(manifestFile()), { recursive: true });
  fs.writeFileSync(manifestFile(), JSON.stringify({ worktrees }));
}

beforeAll(() => {
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_COMMITTER_NAME: "Test",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_EMAIL: "t@example.com",
  });
  resetTrustedGitConfigForTests(EMPTY_TRUSTED_CONFIG);
});
afterAll(() => {
  process.env = savedEnv;
});
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flaio-key-branches-")));
  repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  commit(repo, "README.md");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const login = { key: "PAY-12", title: "Fix login" };

describe("createWorktree with a ticket key", () => {
  it("creates the worktree on the key-named branch and marks it as the ticket's", async () => {
    const info = await createWorktree(repo, "local_A1", login);
    expect(info).toEqual({ worktreePath: worktree("local-a1"), branchName: "PAY-12-fix-login" });
    expect(headOf(worktree("local-a1"))).toBe("PAY-12-fix-login");
    expect(markOf("PAY-12-fix-login")).toBe("local-a1");
    expect((await readManifest(repo)).worktrees["local-a1"]?.branchName).toBe("PAY-12-fix-login");
  });

  it.each([{}, { key: undefined, title: "Fix login" }, { key: "#41", title: "Fix login" }, { key: "PAY-12 --force", title: "x" }])(
    "uses ticket/<id> without a branch-safe key (%o)",
    async (naming) => {
      expect(await createWorktree(repo, "t1", naming)).toMatchObject({ branchName: "ticket/t1" });
      expect(headOf(worktree("t1"))).toBe("ticket/t1");
    },
  );

  it("records ticket/<id> exactly as the manifest expects it for a long id cut at a dash", async () => {
    const id = `${"a".repeat(49)}-tail`;
    expect(await createWorktree(repo, id)).toMatchObject({ branchName: `ticket/${"a".repeat(49)}-` });
    expect(Object.keys((await readManifest(repo)).worktrees)).toHaveLength(1);
  });

  it("keeps the branch a ticket has when a key arrives or changes", async () => {
    await createWorktree(repo, "old");
    expect(await createWorktree(repo, "old", login)).toMatchObject({ branchName: "ticket/old" });
    await createWorktree(repo, "new", login);
    expect(await createWorktree(repo, "new", { key: "WEB-40", title: "Other title" })).toMatchObject({ branchName: "PAY-12-fix-login" });
    expect(branches()).toEqual(["PAY-12-fix-login", "main", "ticket/old"]);
  });

  it("goes back to the ticket's own branch, with its commits, after the worktree was removed", async () => {
    await createWorktree(repo, "t1", login);
    const sha = commit(worktree("t1"), "work.txt");
    await removeWorktree(repo, "t1");
    expect(await createWorktree(repo, "t1", { key: "WEB-40", title: "Renamed" })).toMatchObject({ branchName: "PAY-12-fix-login" });
    expect(git(worktree("t1"), "rev-parse", "HEAD")).toBe(sha);

    fs.rmSync(worktree("t1"), { recursive: true });
    await pruneStaleEntries(repo);
    expect(await createWorktree(repo, "t1", { key: "WEB-40", title: "Renamed" })).toMatchObject({ branchName: "PAY-12-fix-login" });
  });

  it("recognises the ticket's worktree when the manifest was lost", async () => {
    await createWorktree(repo, "t1", login);
    fs.rmSync(manifestFile());
    expect(await createWorktree(repo, "t1", login)).toMatchObject({ branchName: "PAY-12-fix-login" });
  });

  it("never adopts, moves or deletes a branch a person made", async () => {
    git(repo, "checkout", "-q", "-b", "PAY-12-fix-login");
    const theirs = commit(repo, "theirs.txt");
    git(repo, "checkout", "-q", "main");
    expect(await createWorktree(repo, "t1", login)).toMatchObject({ branchName: "ticket/t1" });
    expect(headOf(worktree("t1"))).toBe("ticket/t1");
    await removeWorktree(repo, "t1", true);
    expect(git(repo, "rev-parse", "PAY-12-fix-login")).toBe(theirs);
    expect(branches()).not.toContain("ticket/t1");
    expect(markOf("PAY-12-fix-login")).toBe("");
  });

  it("does not take a name another ticket's branch has", async () => {
    await createWorktree(repo, "a", login);
    expect(await createWorktree(repo, "b", login)).toMatchObject({ branchName: "ticket/b" });
  });

  it("does not take a name a person pushed to origin, fetched or not", async () => {
    const origin = path.join(root, "origin.git");
    git(root, "init", "-q", "--bare", "-b", "main", origin);
    git(repo, "remote", "add", "origin", origin);
    git(repo, "push", "-q", "origin", "main", "main:refs/heads/PAY-12-fix-login");
    git(repo, "update-ref", "-d", "refs/remotes/origin/PAY-12-fix-login");
    expect(await createWorktree(repo, "unfetched", login)).toMatchObject({ branchName: "ticket/unfetched" });
    git(repo, "fetch", "-q", "origin");
    git(repo, "remote", "set-url", "origin", path.join(root, "gone.git"));
    expect(await createWorktree(repo, "fetched", login)).toMatchObject({ branchName: "ticket/fetched" });
  });

  it.each([
    ["with no recorded branch", login],
    ["whose branch the relay recorded", { ...login, branch: "PAY-12-fix-login" }],
    ["renamed since the relay recorded its branch", { ...login, title: "Renamed", branch: "PAY-12-fix-login" }],
  ])("stays off a person's branch it could not see while origin was away, for a ticket %s", async (_name, naming) => {
    const origin = path.join(root, "origin.git");
    git(root, "init", "-q", "--bare", "-b", "main", origin);
    git(repo, "push", "-q", origin, "main");
    const base = git(repo, "rev-parse", "HEAD");
    const person = path.join(root, "person");
    git(root, "clone", "-q", origin, person);
    const theirs = commit(person, "theirs.txt");
    git(person, "push", "-q", "origin", "main:refs/heads/PAY-12-fix-login");
    git(repo, "remote", "add", "origin", path.join(root, "away.git"));

    const info = await createWorktree(repo, "t1", naming);
    expect(info).toMatchObject({ branchName: "ticket/t1" });
    expect(branches()).toEqual(["main", "ticket/t1"]);
    expect(markOf("PAY-12-fix-login")).toBe("");

    git(repo, "remote", "set-url", "origin", origin);
    await prepareTicketBranch(worktree("t1"), info?.branchName ?? "");
    expect(git(worktree("t1"), "rev-parse", "HEAD")).toBe(base);
    expect(git(origin, "rev-parse", "PAY-12-fix-login")).toBe(theirs);
  });

  describe("on another checkout", () => {
    const recorded = { key: "PAY-12", title: "Fix login", branch: "PAY-12-fix-login" };

    /** Job 1 pushes its branch from `repo`, main moves on, and `repo` becomes a fresh single-branch clone. */
    async function pushFromFirstCheckout(naming: { key?: string; title?: string }): Promise<string> {
      const origin = path.join(root, "origin.git");
      git(root, "init", "-q", "--bare", "-b", "main", origin);
      git(repo, "remote", "add", "origin", origin);
      const info = await createWorktree(repo, "t1", naming);
      const sha = commit(worktree("t1"), "job1.txt");
      git(repo, "push", "-q", "origin", info?.branchName ?? "");
      commit(repo, "main-moved.txt");
      git(repo, "push", "-q", "origin", "main");
      repo = path.join(root, "clone");
      git(root, "clone", "-q", "--depth", "50", "--single-branch", `file://${origin}`, repo);
      return sha;
    }

    it("continues the commits of the recorded branch on ticket/<id>: a fetched branch carries no mark, so it is not Flaio's to push", async () => {
      const sha = await pushFromFirstCheckout(login);
      expect(await createWorktree(repo, "t1", { ...recorded, title: "Renamed since" })).toMatchObject({ branchName: "ticket/t1" });
      expect(git(worktree("t1"), "rev-parse", "HEAD")).toBe(sha);
      expect(branches()).toEqual(["main", "ticket/t1"]);
      expect(markOf("PAY-12-fix-login")).toBe("");
      expect((await prepareTicketBranch(worktree("t1"), "ticket/t1")).sync).toBe("remote_branch_absent");
    });

    it("continues ticket/<id> when the ticket got its key later", async () => {
      const sha = await pushFromFirstCheckout({});
      expect(await createWorktree(repo, "t1", { ...recorded, branch: "ticket/t1" })).toMatchObject({ branchName: "ticket/t1" });
      expect(git(worktree("t1"), "rev-parse", "HEAD")).toBe(sha);
    });

    it("still takes no branch the relay did not record, and none that exists here unmarked", async () => {
      await pushFromFirstCheckout(login);
      expect(await createWorktree(repo, "other", login)).toMatchObject({ branchName: "ticket/other" });
      git(repo, "branch", "PAY-12-fix-login");
      expect(await createWorktree(repo, "t1", recorded)).toMatchObject({ branchName: "ticket/t1" });
      expect(markOf("PAY-12-fix-login")).toBe("");
    });

    it.each(["main", "ticket/someone-else", "--force", "PAY-12-fix/../x"])("ignores a recorded name Flaio never gives (%s)", async (branch) => {
      expect(await createWorktree(repo, "t1", { ...login, branch })).toMatchObject({ branchName: "PAY-12-fix-login" });
    });

    it("names a new branch when the recorded one was never pushed, and uses ticket/<id> when origin is away", async () => {
      await pushFromFirstCheckout(login);
      expect(await createWorktree(repo, "t2", { key: "PAY-13", title: "New", branch: "PAY-13-old" })).toMatchObject({ branchName: "PAY-13-new" });
      git(repo, "remote", "set-url", "origin", path.join(root, "gone.git"));
      expect(await createWorktree(repo, "t3", { key: "PAY-14", title: "New", branch: "PAY-14-old" })).toMatchObject({ branchName: "ticket/t3" });
    });
  });

  describe("on another checkout, when the relay sends the last pushed head", () => {
    const BRANCH = "PAY-12-fix-login";
    let origin: string;
    let first: string;
    let second: string;
    let pushedHead: string;

    const tree = (checkout: string): string => path.join(checkout, ".flaio", "worktrees", "t1");
    const fromRelay = (over: object = {}) => ({ ...login, branch: BRANCH, pushedHead, ...over });
    const onOrigin = (branch: string): string => git(origin, "rev-parse", branch);
    const clone = (name: string): string => {
      const target = path.join(root, name);
      git(root, "clone", "-q", `file://${origin}`, target);
      return target;
    };
    /** A person's checkout of `start` pushes one commit to the ticket's branch name. */
    const personPushes = (start: string, ...flags: string[]): string => {
      const person = clone(`person-${start.replace(/\W/g, "-")}`);
      git(person, "checkout", "-q", "-B", "work", start);
      const sha = commit(person, "theirs.txt");
      git(person, "push", "-q", ...flags, "origin", `work:refs/heads/${BRANCH}`);
      return sha;
    };
    const runJob = async (checkout: string, file: string): Promise<string> => {
      const state = await prepareTicketBranch(tree(checkout), headOf(tree(checkout)));
      commit(tree(checkout), file);
      return (await publishTicketBranch(state)).headSha ?? "";
    };
    const expectNotAdopted = async (naming: object, startsAt: string): Promise<void> => {
      const theirs = onOrigin(BRANCH);
      expect(await createWorktree(repo, "t1", naming)).toMatchObject({ branchName: "ticket/t1" });
      expect(git(tree(repo), "rev-parse", "HEAD")).toBe(startsAt);
      expect(markOf(BRANCH)).toBe("");
      expect(branches()).toEqual(["main", "ticket/t1"]);
      await runJob(repo, "job2.txt");
      expect(onOrigin(BRANCH)).toBe(theirs);
    };

    beforeEach(async () => {
      origin = path.join(root, "origin.git");
      git(root, "init", "-q", "--bare", "-b", "main", origin);
      git(repo, "remote", "add", "origin", origin);
      git(repo, "push", "-q", "origin", "main");
      first = repo;
      await createWorktree(first, "t1", login);
      pushedHead = await runJob(first, "job1.txt");
      second = clone("second");
      repo = second;
    });

    it("adopts the branch whose tip is that commit, and pushes the next commits to it", async () => {
      expect(await createWorktree(second, "t1", fromRelay({ title: "Renamed since" }))).toMatchObject({ branchName: BRANCH });
      expect(git(tree(second), "rev-parse", "HEAD")).toBe(pushedHead);
      expect(markOf(BRANCH)).toBe("t1");
      const next = await runJob(second, "job2.txt");
      expect(onOrigin(BRANCH)).toBe(next);
      expect(branches()).toEqual([BRANCH, "main"]);
    });

    it("continues on top of commits a person added to the ticket's branch", async () => {
      const theirs = personPushes(`origin/${BRANCH}`);
      expect(await createWorktree(second, "t1", fromRelay())).toMatchObject({ branchName: BRANCH });
      expect(git(tree(second), "rev-parse", "HEAD")).toBe(theirs);
      await runJob(second, "job2.txt");
      expect(git(origin, "log", "--format=%s", "-3", BRANCH).split("\n")).toEqual(["job2.txt", "theirs.txt", "job1.txt"]);
    });

    it("fast-forwards the first machine's branch when the ticket comes back", async () => {
      await createWorktree(second, "t1", fromRelay());
      const next = await runJob(second, "job2.txt");
      expect(await createWorktree(first, "t1", fromRelay({ pushedHead: next }))).toMatchObject({ branchName: BRANCH });
      expect((await prepareTicketBranch(tree(first), BRANCH)).sync).toBe("fast_forwarded");
      expect(git(tree(first), "rev-parse", "HEAD")).toBe(next);
      expect(onOrigin(BRANCH)).toBe(next);
    });

    it("also fast-forwards it when the first machine's worktree was removed", async () => {
      await createWorktree(second, "t1", fromRelay());
      const next = await runJob(second, "job2.txt");
      await removeWorktree(first, "t1");
      expect(await createWorktree(first, "t1", fromRelay({ pushedHead: next }))).toMatchObject({ branchName: BRANCH });
      expect((await prepareTicketBranch(tree(first), BRANCH)).sync).toBe("fast_forwarded");
      expect(git(tree(first), "rev-parse", "HEAD")).toBe(next);
    });

    it("stops the job, and pushes nothing, when the first machine kept commits it never pushed", async () => {
      commit(tree(first), "unpushed.txt");
      await createWorktree(second, "t1", fromRelay());
      const next = await runJob(second, "job2.txt");
      await expect(prepareTicketBranch(tree(first), BRANCH)).rejects.toMatchObject({ code: "diverged" });
      expect(onOrigin(BRANCH)).toBe(next);
    });

    it.each(["PAY-1", "PAY-123", "WEB-12"])("does not adopt the branch for a ticket with another key (%s)", async (key) => {
      await expectNotAdopted(fromRelay({ key }), pushedHead);
    });

    it("adopts the branch when the ticket has no key that is safe in a branch name", async () => {
      expect(await createWorktree(second, "t1", fromRelay({ key: "#41" }))).toMatchObject({ branchName: BRANCH });
    });

    it("does not adopt a branch a person reset, whether or not the commit is still known here", async () => {
      const theirs = personPushes("origin/main", "--force");
      expect(git(second, "cat-file", "-t", pushedHead)).toBe("commit");
      await expectNotAdopted(fromRelay(), theirs);
    });

    it("does not adopt a branch when the commit is nowhere in the repository", async () => {
      const theirs = personPushes("origin/main", "--force");
      repo = clone("third");
      expect(() => git(repo, "cat-file", "-e", pushedHead)).toThrow();
      await expectNotAdopted(fromRelay(), theirs);
    });

    it("does not adopt a branch for a commit of another branch", async () => {
      const other = clone("other");
      git(other, "checkout", "-q", "-b", "elsewhere");
      const elsewhere = commit(other, "elsewhere.txt");
      git(other, "push", "-q", "origin", "elsewhere");
      git(second, "fetch", "-q", "origin");
      await expectNotAdopted(fromRelay({ pushedHead: elsewhere }), pushedHead);
    });

    it.each([undefined, "", "HEAD", "--fork-point", "main", "a".repeat(39), "a".repeat(41)])("does not adopt a branch for a pushed head that is not a commit id (%s)", async (given) => {
      await expectNotAdopted(fromRelay({ pushedHead: given }), pushedHead);
    });

    it("does not adopt a branch for a shortened form of the right commit", async () => {
      await expectNotAdopted(fromRelay({ pushedHead: pushedHead.slice(0, 12) }), pushedHead);
    });

    /** Flaio's branch is merged on origin and deleted there; main then moves on. */
    const mergeAndDelete = (how: "--no-ff" | "--ff-only", movesOn: boolean): void => {
      const reviewer = clone("reviewer");
      git(reviewer, "merge", "-q", how, "--no-edit", `origin/${BRANCH}`);
      if (movesOn) commit(reviewer, "later.txt");
      git(reviewer, "push", "-q", "origin", "main", `:refs/heads/${BRANCH}`);
    };

    it.each([
      ["a merge commit", "--no-ff", false],
      ["a merge commit, with later work on main", "--no-ff", true],
      ["a fast-forward, so that it is main's tip", "--ff-only", false],
    ] as const)("does not adopt a branch a person made from main after Flaio's was merged with %s", async (_name, how, movesOn) => {
      mergeAndDelete(how, movesOn);
      const theirs = personPushes("origin/main");
      await expectNotAdopted(fromRelay(), theirs);
    });

    it("does not adopt a branch made from a default branch that is not called main", async () => {
      git(origin, "branch", "trunk", "main");
      git(origin, "symbolic-ref", "HEAD", "refs/heads/trunk");
      git(origin, "update-ref", "refs/heads/trunk", pushedHead);
      await expectNotAdopted(fromRelay(), pushedHead);
    });

    it.each([
      ["is detached", () => git(origin, "update-ref", "--no-deref", "HEAD", "main")],
      ["names a branch that does not exist", () => git(origin, "symbolic-ref", "HEAD", "refs/heads/gone")],
    ])("does not adopt a branch when origin's HEAD %s", async (_name, breakHead) => {
      breakHead();
      await expectNotAdopted(fromRelay(), pushedHead);
    });

    it("does not adopt a branch when the default branch cannot be fetched", async () => {
      const other = clone("other");
      commit(other, "main-moved.txt");
      git(other, "push", "-q", "origin", "main");
      const lock = path.join(second, ".git", "refs", "remotes", "origin", "main.lock");
      fs.mkdirSync(path.dirname(lock), { recursive: true });
      fs.writeFileSync(lock, "");
      await expectNotAdopted(fromRelay(), pushedHead);
    });

    const shallowClone = (): string => {
      const target = path.join(root, "shallow");
      git(root, "clone", "-q", "--depth", "1", `file://${origin}`, target);
      return target;
    };

    it("does not adopt a branch in a shallow clone whose cut hides that the commit was merged", async () => {
      mergeAndDelete("--no-ff", true);
      const theirs = personPushes("origin/main~1");
      repo = shallowClone();
      git(repo, "fetch", "-q", "origin", `+refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}`);
      expect(() => git(repo, "merge-base", "--is-ancestor", pushedHead, `origin/${BRANCH}`)).not.toThrow();
      expect(() => git(repo, "merge-base", "--is-ancestor", pushedHead, "origin/main")).toThrow();
      await expectNotAdopted(fromRelay(), theirs);
    });

    it("does not adopt an unmerged branch in a shallow clone either: git cannot tell the two apart there", async () => {
      repo = shallowClone();
      await expectNotAdopted(fromRelay(), pushedHead);
    });

    it("does not adopt a branch that exists here without the mark", async () => {
      git(second, "branch", "--no-track", BRANCH, `origin/${BRANCH}`);
      expect(await createWorktree(second, "t1", fromRelay())).toMatchObject({ branchName: "ticket/t1" });
      expect(markOf(BRANCH)).toBe("");
    });

    it.each(["the branch fetched earlier", "the local HEAD"])("uses ticket/<id> while origin is away, although %s contains the commit", async (where) => {
      if (where === "the local HEAD") git(second, "merge", "-q", "--ff-only", pushedHead);
      git(second, "remote", "set-url", "origin", path.join(root, "gone.git"));
      expect(await createWorktree(second, "t1", fromRelay())).toMatchObject({ branchName: "ticket/t1" });
      expect(branches()).toEqual(["main", "ticket/t1"]);
    });
  });

  it("shares the marks with linked worktrees, also with extensions.worktreeConfig", async () => {
    git(repo, "config", "extensions.worktreeConfig", "true");
    await createWorktree(repo, "t1", login);
    expect((await readBranchMarks(worktree("t1"))).get("PAY-12-fix-login")).toBe("t1");
  });
});

describe("manifest trust in key-named branches", () => {
  it("keeps a marked entry and drops every other key-named or foreign branch", () => {
    const marks = new Map([
      ["PAY-12-fix-login", "a"],
      ["PAY-13-other", "b"],
      ["main", "main-owner"],
      ["ticket/other", "c"],
      ["PAY-12-fix/../x", "d"],
    ]);
    const raw = {
      worktrees: {
        a: entry("a", "PAY-12-fix-login"),
        unmarked: entry("unmarked", "PAY-14-mine"),
        stolen: entry("stolen", "PAY-13-other"),
        "main-owner": entry("main-owner", "main"),
        c: entry("c", "ticket/other"),
        d: entry("d", "PAY-12-fix/../x"),
      },
    };
    expect(trustedManifest(repo, raw, marks)).toEqual({ worktrees: { a: entry("a", "PAY-12-fix-login") } });
    expect(trustedManifest(repo, raw)).toEqual({ worktrees: {} });
  });

  it("reads the marks from .git/config only, not from a file it includes", async () => {
    git(repo, "branch", "PAY-12-fix-login");
    fs.writeFileSync(path.join(repo, "shared.gitconfig"), '[branch "PAY-12-fix-login"]\n\tflaioTicket = t1\n');
    git(repo, "config", "--local", "include.path", "../shared.gitconfig");
    plantManifest({ t1: entry("t1", "PAY-12-fix-login") });
    expect(git(repo, "config", "--get", "branch.PAY-12-fix-login.flaioTicket")).toBe("t1");
    expect((await readManifest(repo)).worktrees).toEqual({});
  });

  it("cleanup deletes the ticket's marked branch, and leaves the branch of a dropped entry", async () => {
    await createWorktree(repo, "a", login);
    await createWorktree(repo, "b", { key: "PAY-13", title: "Other" });
    const trusted = (await readManifest(repo)).worktrees.a;
    expect(ticketAgentPermissions({ kind: "implement", permissionMode: "acceptEdits" }, { flaioPushes: true, branchName: trusted?.branchName }).allow).toContain(
      "Bash(git push origin PAY-12-fix-login)",
    );
    await removeWorktree(repo, "a", true);
    expect(branches()).not.toContain("PAY-12-fix-login");
    expect(markOf("PAY-12-fix-login")).toBe("");

    plantManifest({ c: entry("c", "PAY-13-other") });
    const dropped = (await readManifest(repo)).worktrees.c;
    expect(dropped).toBeUndefined();
    const { allow } = ticketAgentPermissions({ kind: "implement", permissionMode: "acceptEdits" }, { flaioPushes: true, branchName: dropped?.branchName });
    expect(allow.filter((rule) => rule.includes("push"))).toEqual([]);
    await removeWorktree(repo, "c", true);
    expect(branches()).toContain("PAY-13-other");
  });
});
