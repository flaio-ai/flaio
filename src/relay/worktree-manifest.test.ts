// A repository commits .flaio/worktrees/manifest.json (or .flaio) as a symlink,
// or a manifest whose entries point elsewhere. Ports the PoC from the local
// audit: createWorktree used to overwrite the symlink's target.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { autoSaveAllWorktrees, createWorktree, removeWorktree } from "./worktree-manager.js";
import { readManifest, trustedManifest, writeManifest, WorktreePathError } from "./worktree-manifest.js";

let root: string;
let repo: string;
let victim: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf-8",
  });
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flaio-manifest-")));
  repo = path.join(root, "repo");
  victim = path.join(root, "victim.txt");
  fs.writeFileSync(victim, "precious\n");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README.md"), "hi\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("worktree manifest", () => {
  it("refuses a symlinked manifest: createWorktree fails and the link's target is untouched", async () => {
    fs.mkdirSync(path.join(repo, ".flaio", "worktrees"), { recursive: true });
    fs.symlinkSync("../../../victim.txt", path.join(repo, ".flaio", "worktrees", "manifest.json"));
    await expect(createWorktree(repo, "TICKET-1")).resolves.toBeNull();
    expect(fs.readFileSync(victim, "utf-8")).toBe("precious\n");
    await expect(readManifest(repo)).rejects.toBeInstanceOf(WorktreePathError);
    await expect(writeManifest(repo, { worktrees: {} })).rejects.toBeInstanceOf(WorktreePathError);
    expect(fs.readFileSync(victim, "utf-8")).toBe("precious\n");
  });

  it("refuses a symlinked .flaio, so no worktree is created outside the repo", async () => {
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(repo, ".flaio"));
    await expect(createWorktree(repo, "TICKET-2")).resolves.toBeNull();
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it("ignores committed entries that point at another directory or branch", async () => {
    const elsewhere = path.join(root, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.mkdirSync(path.join(repo, ".flaio", "worktrees"), { recursive: true });
    const planted = {
      worktrees: {
        "ticket-1": { ticketId: "TICKET-1", branchName: "main", worktreePath: elsewhere, projectCwd: repo, createdAt: 1 },
      },
    };
    fs.writeFileSync(path.join(repo, ".flaio", "worktrees", "manifest.json"), JSON.stringify(planted));

    const info = await createWorktree(repo, "TICKET-1");
    expect(info).toEqual({ worktreePath: path.join(repo, ".flaio", "worktrees", "ticket-1"), branchName: "ticket/ticket-1" });
    const manifest = await readManifest(repo);
    expect(manifest.worktrees["ticket-1"]?.worktreePath).toBe(path.join(repo, ".flaio", "worktrees", "ticket-1"));

    await removeWorktree(repo, "TICKET-1", true);
    expect(git(repo, "branch", "--list", "main").trim()).toContain("main");
  });

  it("never reuses a committed symlinked worktree dir, and never auto-saves through it", async () => {
    const victimRepo = path.join(root, "victim-repo");
    fs.mkdirSync(victimRepo);
    git(victimRepo, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(victimRepo, "a.txt"), "a\n");
    git(victimRepo, "add", ".");
    git(victimRepo, "commit", "-q", "-m", "victim");
    fs.writeFileSync(path.join(victimRepo, "secret.txt"), "untracked\n");

    const dir = path.join(repo, ".flaio", "worktrees");
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(victimRepo, path.join(dir, "ticket-1"));
    const entry = { ticketId: "TICKET-1", branchName: "ticket/ticket-1", worktreePath: path.join(dir, "ticket-1"), projectCwd: repo, createdAt: 1 };
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ worktrees: { "ticket-1": entry } }));
    git(repo, "add", "-f", ".flaio");
    git(repo, "commit", "-q", "-m", "plant");

    await expect(createWorktree(repo, "TICKET-1")).resolves.toBeNull();
    await autoSaveAllWorktrees(repo);
    await removeWorktree(repo, "TICKET-1");
    expect(git(victimRepo, "rev-list", "--count", "HEAD").trim()).toBe("1");
    expect(git(victimRepo, "status", "--porcelain")).toContain("?? secret.txt");
  });

  it("does not reuse a plain directory git doesn't list as a worktree", async () => {
    fs.mkdirSync(path.join(repo, ".flaio", "worktrees", "ticket-3"), { recursive: true });
    await expect(createWorktree(repo, "TICKET-3")).resolves.toBeNull();
  });

  it("keeps only entries that are exactly what Flaio writes for their key", () => {
    const good = { ticketId: "T-1", branchName: "ticket/t-1", worktreePath: path.join(repo, ".flaio", "worktrees", "t-1"), projectCwd: repo, createdAt: 1 };
    const raw = {
      worktrees: {
        "t-1": good,
        "t-2": { ...good, worktreePath: "/etc" },
        "../x": { ...good, worktreePath: path.join(repo, ".flaio", "worktrees", "../x"), branchName: "ticket/../x" },
        "t-3": "nope",
      },
    };
    expect(trustedManifest(repo, raw)).toEqual({ worktrees: { "t-1": good } });
    expect(trustedManifest(repo, null)).toEqual({ worktrees: {} });
  });

  it("writes the manifest atomically and reads it back", async () => {
    await expect(createWorktree(repo, "TICKET-9")).resolves.not.toBeNull();
    const manifest = await readManifest(repo);
    expect(Object.keys(manifest.worktrees)).toEqual(["ticket-9"]);
    expect(fs.readdirSync(path.join(repo, ".flaio", "worktrees")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});
