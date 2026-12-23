import { beforeEach, describe, expect, it, vi } from "vitest";

const logged = vi.hoisted(() => [] as string[]);
vi.mock("../connectors/debug.js", () => ({ DEBUG: true, makeDebugLog: () => (msg: string) => void logged.push(msg) }));
vi.mock("./origin-branches.js", () => ({ refsUnder: vi.fn(async () => []), isOnOrigin: vi.fn(), fetchFromOrigin: vi.fn(), fetchDefaultBranch: vi.fn(), isShallowClone: vi.fn(), commitOf: vi.fn(), containsCommit: vi.fn() }));
vi.mock("./branch-marks.js", () => ({ branchesMarkedFor: () => [], readBranchMarks: async () => new Map(), markBranch: vi.fn() }));
vi.mock("./safe-git.js", async (original) => ({ ...(await original<object>()), runSafeGit: vi.fn() }));

import { markBranch } from "./branch-marks.js";
import { commitOf, containsCommit, fetchDefaultBranch, fetchFromOrigin, isOnOrigin, isShallowClone } from "./origin-branches.js";
import { runSafeGit } from "./safe-git.js";
import { branchForWorktree } from "./ticket-worktree-branch.js";

const ARGV = "git -c http.https://git.acme.test/.extraHeader=PRIVATE-TOKEN: s3cret -c url.https://me:s3cret@git.acme.test/.insteadOf=acme: ls-remote";
const timedOut = Object.assign(new Error(`Command failed: ${ARGV}`), { stderr: "", killed: true, signal: "SIGTERM" });
const refused = Object.assign(new Error(`Command failed: ${ARGV}\nfatal`), {
  code: 128,
  stderr: "fatal: unable to access 'https://me:s3cret@git.acme.test/app/': 403\n",
});

const naming = { key: "PAY-12", title: "Fix login" };
const branchFor = (branch?: string, pushedHead?: string) => branchForWorktree("/repo", { manifestKey: "t1", naming: { ...naming, branch, pushedHead }, recordedBranch: null });

describe("what the debug log says about a failed git call", () => {
  beforeEach(() => {
    logged.length = 0;
    vi.resetAllMocks();
  });

  it.each([
    ["timed out", timedOut, "git timed out"],
    ["was refused", refused, "403"],
  ])("names the reason and never the arguments when it %s", async (_name, err, reason) => {
    vi.mocked(isOnOrigin).mockRejectedValue(err);
    vi.mocked(runSafeGit).mockRejectedValue(err);
    await branchFor();
    await branchFor("PAY-12-fix-login");
    vi.mocked(isOnOrigin).mockResolvedValue(true);
    vi.mocked(fetchFromOrigin).mockResolvedValue("refs/remotes/origin/ticket/t1");
    await branchFor("ticket/t1");
    vi.mocked(containsCommit).mockRejectedValue(err);
    await branchFor("PAY-12-fix-login", "a".repeat(40));
    vi.mocked(isOnOrigin).mockResolvedValue(false);
    await branchFor();

    const said = logged.join("\n");
    for (const step of ["could not ask origin", "could not create", "could not fetch", "could not continue", "could not adopt"]) expect(said).toContain(step);
    expect(said).toContain(reason);
    expect(said).not.toContain("s3cret");
    expect(said).not.toContain("extraHeader");
  });
});

describe("a recorded branch with a pushed head", () => {
  const PUSHED = "a".repeat(40);
  const BRANCH = "PAY-12-fix-login";
  const adopt = () => branchFor(BRANCH, PUSHED);
  const startOfNewBranch = () => vi.mocked(runSafeGit).mock.calls.map(([, args]) => args.at(-1));

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(isOnOrigin).mockResolvedValue(true);
    vi.mocked(fetchFromOrigin).mockResolvedValue(`refs/remotes/origin/${BRANCH}`);
    vi.mocked(commitOf).mockResolvedValue("b".repeat(40));
    vi.mocked(fetchDefaultBranch).mockResolvedValue("refs/remotes/origin/main");
    vi.mocked(containsCommit).mockImplementation(async (_repo, tip) => tip !== "refs/remotes/origin/main");
    vi.mocked(isShallowClone).mockResolvedValue(false);
    vi.mocked(markBranch).mockResolvedValue(undefined);
    vi.mocked(runSafeGit).mockResolvedValue({ stdout: "", stderr: "" });
  });

  it("is adopted when it contains the commit and the default branch does not", async () => {
    expect(await adopt()).toEqual({ branchName: BRANCH, exists: true });
    expect(markBranch).toHaveBeenCalledWith("/repo", BRANCH, "t1");
  });

  it.each([
    ["timed out", timedOut],
    ["was refused", refused],
  ])("is not adopted when fetching the default branch %s", async (_name, err) => {
    vi.mocked(fetchDefaultBranch).mockRejectedValue(err);
    expect(await adopt()).toEqual({ branchName: "ticket/t1", exists: true });
    expect(startOfNewBranch()).toEqual([`refs/remotes/origin/${BRANCH}`]);
    expect(markBranch).not.toHaveBeenCalled();
  });

  it("is not adopted when fetching it timed out", async () => {
    vi.mocked(fetchFromOrigin).mockRejectedValue(timedOut);
    expect(await adopt()).toEqual({ branchName: "ticket/t1", exists: true });
    expect(startOfNewBranch()).toEqual(["HEAD"]);
    expect(markBranch).not.toHaveBeenCalled();
  });

  it("is not adopted when git fails to compare the commit with the default branch", async () => {
    vi.mocked(containsCommit).mockResolvedValueOnce(true).mockRejectedValueOnce(refused);
    expect(await adopt()).toEqual({ branchName: "ticket/t1", exists: true });
    expect(markBranch).not.toHaveBeenCalled();
  });
});
