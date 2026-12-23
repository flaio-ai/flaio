import { beforeEach, describe, expect, it, vi } from "vitest";

const logged = vi.hoisted(() => [] as string[]);
vi.mock("../connectors/debug.js", () => ({ DEBUG: true, makeDebugLog: () => (msg: string) => void logged.push(msg) }));
vi.mock("./origin-branches.js", () => ({ refsUnder: vi.fn(async () => []), isOnOrigin: vi.fn(), fetchFromOrigin: vi.fn(), commitOf: vi.fn(), containsCommit: vi.fn() }));
vi.mock("./branch-marks.js", () => ({ branchesMarkedFor: () => [], readBranchMarks: async () => new Map(), markBranch: vi.fn() }));
vi.mock("./safe-git.js", async (original) => ({ ...(await original<object>()), runSafeGit: vi.fn() }));

import { containsCommit, fetchFromOrigin, isOnOrigin } from "./origin-branches.js";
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
