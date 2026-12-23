// Key-named ticket branches against real repositories: created and marked,
// kept, trusted only with the mark, and never a person's.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readBranchMarks } from "./branch-marks.js";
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
    expect(await createWorktree(repo, "offline", { key: "PAY-13", title: "Free" })).toMatchObject({ branchName: "PAY-13-free" });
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
