import { describe, expect, it } from "vitest";
import { buildRunnerRegisterMsg, collectRepos, getCliVersion, normalizeRepoUrl } from "./runner-info.js";
import { RelayToCliMsgSchema } from "./relay-message-schemas.js";

describe("normalizeRepoUrl", () => {
  it.each([
    ["git@github.com:Flaio-AI/flaio.git", "github.com/flaio-ai/flaio"],
    ["https://github.com/flaio-ai/flaio", "github.com/flaio-ai/flaio"],
    ["https://user@github.com/flaio-ai/flaio.git", "github.com/flaio-ai/flaio"],
    ["ssh://git@gitlab.example.com:2222/team/app.git", "gitlab.example.com:2222/team/app"],
  ])("%s → %s", (input, expected) => {
    expect(normalizeRepoUrl(input)).toBe(expected);
  });
});

describe("buildRunnerRegisterMsg", () => {
  it("reports id, drivers, normalized unique repos, concurrency and version", async () => {
    const origins: Record<string, string | null> = {
      "/a": "git@github.com:org/one.git",
      "/b": "https://github.com/org/one",
      "/c": null,
    };
    const msg = await buildRunnerRegisterMsg({
      runnerId: "runner-1",
      drivers: ["claude"],
      projectCwds: ["/a", "/b", "/c", "/a"],
      maxConcurrent: 2.7,
      hostname: "box",
      platform: "linux",
      arch: "arm64",
      cliVersion: "9.9.9",
      getOrigin: async (cwd) => origins[cwd] ?? null,
    });
    expect(msg).toEqual({
      type: "cli_runner_register",
      runner: {
        id: "runner-1",
        orgId: null,
        kind: "local",
        hostname: "box",
        platform: "linux",
        arch: "arm64",
        drivers: ["claude"],
        repos: ["github.com/org/one"],
        maxConcurrent: 2,
        cliVersion: "9.9.9",
        capabilities: ["orchestrator_handoff"],
        orchestrator: { running: false },
      },
    });
  });

  it("reports whether the orchestrator runs at the moment the message is complete", async () => {
    const state = { running: true };
    const msg = await buildRunnerRegisterMsg({
      runnerId: "r",
      drivers: [],
      projectCwds: ["/a"],
      maxConcurrent: 1,
      getOrigin: async () => {
        state.running = false;
        return null;
      },
      orchestratorRunning: () => state.running,
    });
    expect(msg.runner.orchestrator).toEqual({ running: false });
  });

  const registerWith = (extra: { label?: string; platform?: string; arch?: string }) =>
    buildRunnerRegisterMsg({ runnerId: "r", drivers: [], projectCwds: [], maxConcurrent: 1, hostname: "box", ...extra });

  it("reports the label trimmed and capped at 64 characters", async () => {
    expect((await registerWith({ label: "  Studio Mac  " })).runner.label).toBe("Studio Mac");
    expect((await registerWith({ label: "x".repeat(100) })).runner.label).toBe("x".repeat(64));
  });

  it("omits the label when blank or not configured", async () => {
    expect(await registerWith({ label: "   " })).not.toHaveProperty("runner.label");
    expect(await registerWith({})).not.toHaveProperty("runner.label");
  });

  it("defaults platform and arch to this machine", async () => {
    const msg = await registerWith({});
    expect(msg.runner.platform).toBe(process.platform);
    expect(msg.runner.arch).toBe(process.arch);
  });

  it("tolerates failing git lookups", async () => {
    expect(await collectRepos(["/x"], async () => Promise.reject(new Error("boom")))).toEqual([]);
  });

  it("reads the CLI version from package.json", () => {
    const saved = process.env.FLAIO_VERSION;
    delete process.env.FLAIO_VERSION;
    try {
      expect(getCliVersion()).toMatch(/^\d+\.\d+\.\d+/);
    } finally {
      if (saved !== undefined) process.env.FLAIO_VERSION = saved;
    }
  });
});

describe("relay_run_job schema", () => {
  it("keeps the Stage 2 job fields", () => {
    const parsed = RelayToCliMsgSchema.parse({
      type: "relay_run_job",
      job: {
        id: "j1",
        ticketId: "t1",
        ownerUid: "u",
        orgId: null,
        kind: "plan",
        prompt: null,
        permissionMode: "plan",
        status: "claimed",
        runnerId: "r",
        leaseExpiresAt: null,
        attempts: 1,
        maxAttempts: 3,
        error: null,
        createdAt: 1,
        updatedAt: 1,
        availableAt: null,
        runOptions: { iteration: 2, useWorktree: true },
        result: null,
      },
      ticket: { id: "t1", title: "T", cwd: "~/x", useWorktree: true, driverName: "claude", model: null, agentSession: null },
      briefMarkdown: "# B",
      systemInstructions: [],
    });
    expect(parsed.type === "relay_run_job" && parsed.job.runOptions).toEqual({ iteration: 2, useWorktree: true });
  });
});

describe("buildRunnerRegisterMsg workspace", () => {
  const base = {
    runnerId: "runner-1",
    drivers: [],
    projectCwds: [],
    maxConcurrent: 1,
    hostname: "box",
    cliVersion: "1.0.0",
  };

  it("sends the chosen org workspace, with orgId left for the relay to derive", async () => {
    const msg = await buildRunnerRegisterMsg({ ...base, workspaceId: "org_1" });
    expect(msg.runner.workspaceId).toBe("org_1");
    expect(msg.runner.orgId).toBeNull();
  });

  it("omits workspaceId for the personal workspace (missing = personal)", async () => {
    const msg = await buildRunnerRegisterMsg(base);
    expect(msg.runner).not.toHaveProperty("workspaceId");
    expect(msg.runner.orgId).toBeNull();
    expect(JSON.parse(JSON.stringify(msg)).runner).not.toHaveProperty("workspaceId");
  });

  it("treats an empty workspaceId as personal", async () => {
    const msg = await buildRunnerRegisterMsg({ ...base, workspaceId: "" });
    expect(msg.runner).not.toHaveProperty("workspaceId");
  });
});
