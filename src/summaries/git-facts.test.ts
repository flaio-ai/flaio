import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { HandoffEvidence } from "../handoff/note-builder.js";
import { buildGitFactsSummary, commitsLine, countCommitsSince, workingTreeLine } from "./git-facts.js";

type GitEvidence = Pick<HandoffEvidence, "isGitRepo" | "branch" | "statusEntries" | "changedPaths" | "dirty" | "diffStat" | "recentCommits">;

function evidence(patch: Partial<GitEvidence> = {}): GitEvidence {
  return { isGitRepo: true, branch: "feat/x", statusEntries: [], changedPaths: [], dirty: false, diffStat: null, recentCommits: [], ...patch };
}

const BASE = { cwd: "/work/acme-api", driver: "claude", startedAt: 0, endedAt: 12 * 60_000 };

describe("buildGitFactsSummary", () => {
  it("names branch, duration, commits and a clean tree", async () => {
    const text = await buildGitFactsSummary(BASE, {
      collectGit: async () => evidence(),
      commitsSince: async () => ["Add parser", "Wire relay", "Fix test", "Docs"],
    });
    expect(text.split("\n")).toEqual([
      "The claude agent worked in acme-api on branch feat/x for 12 minutes (no summary from the agent).",
      '4 commit(s): "Add parser", "Wire relay", "Fix test" and 1 more.',
      "The working tree is clean.",
    ]);
  });

  it("reports uncommitted changes with the diff totals", async () => {
    const text = await buildGitFactsSummary(BASE, {
      collectGit: async () =>
        evidence({ dirty: true, changedPaths: ["a.ts", "b.ts"], diffStat: " a.ts | 2 +-\n 2 files changed, 3 insertions(+)" }),
      commitsSince: async () => [],
    });
    expect(text).toContain("No commits during the session.");
    expect(text).toContain("Uncommitted changes in 2 path(s) (2 files changed, 3 insertions(+)).");
  });

  it("says so outside a git repository, and survives failing git", async () => {
    const notRepo = await buildGitFactsSummary(BASE, { collectGit: async () => evidence({ isGitRepo: false }), commitsSince: async () => [] });
    expect(notRepo).toContain("not a git repository");
    const broken = await buildGitFactsSummary(BASE, {
      collectGit: async () => {
        throw new Error("boom");
      },
      commitsSince: async () => {
        throw new Error("boom");
      },
    });
    expect(broken).toContain("not a git repository");
  });
});

describe("countCommitsSince (real git)", () => {
  let dir = "";
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "ignore" });

  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "flaio-k3-git-"));
    git("init", "-q");
    writeFileSync(path.join(dir, "a.txt"), "a");
    git("add", "a.txt");
    git("commit", "-q", "-m", "first");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("counts commits made since the start, and none from the future", async () => {
    expect(await countCommitsSince(dir, Date.now() - 60_000)).toBe(1);
    expect(await countCommitsSince(dir, Date.now() + 3_600_000)).toBe(0);
  });

  it("returns 0 outside a repository and for a bad start", async () => {
    expect(await countCommitsSince(os.tmpdir(), Date.now() - 60_000)).toBe(0);
    expect(await countCommitsSince(dir, Number.NaN)).toBe(0);
  });
});

describe("commitsLine", () => {
  it("names the newest three subjects and counts the rest", () => {
    expect(commitsLine(["a", "b", "c", "d", "e"])).toBe('5 commit(s): "a", "b", "c" and 2 more.');
    expect(commitsLine(["x".repeat(90)])).toBe(`1 commit(s): "${"x".repeat(79)}…".`);
  });

  it("says so when there are none", () => {
    expect(commitsLine([])).toBe("No commits during the session.");
  });
});

describe("workingTreeLine", () => {
  it("counts uncommitted paths and adds the diff totals line", () => {
    expect(workingTreeLine({ dirty: true, changedPaths: ["a", "b"], diffStat: " a | 1 +\n 2 files changed, 3 insertions(+)\n" })).toBe(
      "Uncommitted changes in 2 path(s) (2 files changed, 3 insertions(+)).",
    );
  });

  it("is clean without changes, and leaves out totals git did not give", () => {
    expect(workingTreeLine({ dirty: false, changedPaths: [], diffStat: null })).toBe("The working tree is clean.");
    expect(workingTreeLine({ dirty: true, changedPaths: ["a"], diffStat: "garbage" })).toBe("Uncommitted changes in 1 path(s).");
  });
});
