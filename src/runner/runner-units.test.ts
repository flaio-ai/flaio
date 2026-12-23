import { describe, expect, it } from "vitest";
import { ALLOW_SECRET_ENV_MARKER, buildChildEnv } from "../terminal/pty-manager.js";
import { openProviderAccess, providerSessionEnv } from "./agent-env.js";
import { authHeaderEnv, redact, shallowClone, type GitExec } from "./git-checkout.js";
import { readRunnerConfig, RUNNER_ENV } from "./runner-config.js";
import { UsageCollector } from "./usage.js";
import { resolveCloudCwd } from "./command.js";

describe("agent env: provider key allow path", () => {
  it("scrubs inherited provider keys and runner secrets", () => {
    const env = buildChildEnv(
      { PATH: "/bin", OPENROUTER_API_KEY: "leak", ANTHROPIC_API_KEY: "leak", GITHUB_TOKEN_FLAIO_RUNNER: "gh", FLAIO_RUNNER_TOKEN: "t" },
      undefined,
    );
    expect(env).toEqual({ PATH: "/bin" });
  });

  it("drops explicit sensitive keys unless the explicit env names them", () => {
    expect(buildChildEnv({}, { GITHUB_TOKEN: "x", FOO: "1" })).toEqual({ FOO: "1" });
    const env = buildChildEnv(
      { ANTHROPIC_API_KEY: "parent" },
      { ...providerSessionEnv({ provider: "openrouter", providerApiKey: "sk-or-1" }), GITHUB_TOKEN: "x" },
    );
    expect(env).toEqual({ OPENROUTER_API_KEY: "sk-or-1" });
    expect(env[ALLOW_SECRET_ENV_MARKER]).toBeUndefined();
  });

  it("maps each provider to its key variable", () => {
    expect(Object.keys(providerSessionEnv({ provider: "anthropic", providerApiKey: "k" }))).toContain("ANTHROPIC_API_KEY");
    expect(Object.keys(providerSessionEnv({ provider: "openai", providerApiKey: "k" }))).toContain("OPENAI_API_KEY");
  });
});

describe("agent env: provider access", () => {
  const secret = "sk-real-credential-1";
  const providers = [
    { provider: "anthropic", keyEnv: "ANTHROPIC_API_KEY", baseUrlEnv: "FLAIO_ANTHROPIC_BASE_URL" },
    { provider: "openrouter", keyEnv: "OPENROUTER_API_KEY", baseUrlEnv: "FLAIO_OPENROUTER_BASE_URL" },
    { provider: "openai", keyEnv: "OPENAI_API_KEY", baseUrlEnv: "FLAIO_OPENAI_BASE_URL" },
  ] as const;

  it.each(providers)("$provider: the agent gets a loopback address and a placeholder, never the credential", async ({ provider, keyEnv, baseUrlEnv }) => {
    const runnerEnv = { PATH: "/bin", [baseUrlEnv]: "https://provider.invalid/v1" };
    const access = await openProviderAccess({ provider, providerApiKey: secret }, runnerEnv);
    const env = buildChildEnv(runnerEnv, access.env);
    access.close();
    expect(env).toEqual({
      PATH: "/bin",
      [keyEnv]: "flaio-forwarded",
      [baseUrlEnv]: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{64}$/),
    });
    expect(JSON.stringify(access.env)).not.toContain(secret);
    expect(JSON.stringify(access.env)).not.toContain(Buffer.from(secret).toString("base64"));
  });

  it.each(providers)("$provider: without its base URL variable the env is the key, as before", async ({ provider, baseUrlEnv }) => {
    const secrets = { provider, providerApiKey: secret };
    const others = Object.fromEntries(providers.filter((p) => p.provider !== provider).map((p) => [p.baseUrlEnv, "https://x.invalid"]));
    expect((await openProviderAccess(secrets, others)).env).toEqual(providerSessionEnv(secrets));
    expect((await openProviderAccess(secrets, { [baseUrlEnv]: " " })).env).toEqual(providerSessionEnv(secrets));
  });

  it("rejects a base URL it cannot forward to instead of falling back to the key", async () => {
    const opened = openProviderAccess({ provider: "openai", providerApiKey: secret }, { FLAIO_OPENAI_BASE_URL: "file:///etc" });
    await expect(opened).rejects.toThrow(/base URL is not a valid/);
  });
});

describe("UsageCollector", () => {
  it("counts each step part once, summing across parts", () => {
    const u = new UsageCollector();
    u.push('{"type":"step_finish","part":{"id":"prt_1","messageID":"m1","tokens":{"input":5,"output":1},"cost":0.1}}\n');
    u.push('{"type":"step_finish","part":{"id":"prt_2","messageID":"m1","tokens":{"input":7,"output":2},"cost":0.2}}\n');
    u.push('{"type":"step_finish","part":{"id":"prt_2","messageID":"m1","tokens":{"input":7,"output":2},"cost":0.2}}\n');
    expect(u.total()).toMatchObject({ inputTokens: 12, outputTokens: 3 });
    expect(u.total().costUsd).toBeCloseTo(0.3);
  });

  it("sums tokens and cost per message, counting cumulative updates once", () => {
    const u = new UsageCollector();
    u.push('{"type":"step","part":{"messageID":"m1","tokens":{"input":10,"output":5,"cache":{"read":2}},"cost":0.01}}\n');
    u.push('{"type":"step","part":{"messageID":"m1","tokens":{"input":20,"output":8,"cache":{"read":3}},"cost":0.02}}\n{"type":"te');
    u.push('xt","part":{"messageID":"m2","tokens":{"input":1,"output":1,"reasoning":1},"cost":0.005}}\nnot json\n');
    u.flush();
    expect(u.total()).toEqual({ inputTokens: 21, outputTokens: 10, cacheReadTokens: 3, costUsd: 0.025 });
  });

  it("reports zero and a null cost when nothing matches", () => {
    const u = new UsageCollector();
    u.push("plain output\n");
    expect(u.total()).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: null });
  });
});

describe("shallowClone", () => {
  it("passes the token only through the clone's own env, hardened, and installs no credential helper", async () => {
    const calls: { args: string[]; env?: NodeJS.ProcessEnv }[] = [];
    const git: GitExec = async (args, opts) => {
      calls.push({ args, env: opts.env });
      return { stdout: "" };
    };
    const dir = "/tmp/flaio-runner-test-nonexistent";
    const target = await shallowClone({ repository: "acme/web", token: "ghs_SECRET", dir, git, baseEnv: { PATH: "/bin", GIT_DIR: "/evil" } });
    expect(target).toBe(`${dir}/web`);
    expect(calls).toHaveLength(1); // no `git config credential.helper` afterwards
    const clone = calls[0];
    expect(clone.args).toContain("https://github.com/acme/web.git");
    expect(clone.args.join(" ")).not.toContain("ghs_SECRET");
    expect(clone.args).toContain("--depth");
    expect(clone.args).toContain("--no-recurse-submodules");
    expect(clone.args).toContain("core.hooksPath=/dev/null");
    expect(clone.env?.GIT_CONFIG_VALUE_0).toBe(authHeaderEnv("ghs_SECRET").GIT_CONFIG_VALUE_0);
    expect(clone.env?.GIT_TERMINAL_PROMPT).toBe("0");
    expect(clone.env?.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(clone.env?.GIT_DIR).toBeUndefined();
    expect(JSON.stringify(calls)).not.toContain("credential.https");
  });

  it("rejects odd repository names and redacts the token from errors", async () => {
    await expect(shallowClone({ repository: "../x", token: null, dir: "/tmp/x" })).rejects.toThrow(/Invalid repository/);
    const git: GitExec = async () => {
      throw Object.assign(new Error("boom"), { stderr: "fatal: auth ghs_SECRET failed" });
    };
    await expect(
      shallowClone({ repository: "acme/web", token: "ghs_SECRET", dir: "/tmp/flaio-runner-test-nonexistent", git }),
    ).rejects.toThrow(/fatal: auth \*\*\* failed/);
    expect(redact("a ghs_SECRET b", "ghs_SECRET")).toBe("a *** b");
  });
});

describe("readRunnerConfig", () => {
  it("validates and removes the token from the env", () => {
    const env: NodeJS.ProcessEnv = {
      [RUNNER_ENV.token]: "frt_abc",
      [RUNNER_ENV.relayUrl]: "wss://api.flaio.ai",
      [RUNNER_ENV.jobId]: "job_1",
    };
    const cfg = readRunnerConfig(env);
    expect(cfg.token).toBe("frt_abc");
    expect(env[RUNNER_ENV.token]).toBeUndefined();
  });

  it("fails on missing or bad values", () => {
    expect(() => readRunnerConfig({})).toThrow(/Missing/);
    expect(() =>
      readRunnerConfig({ [RUNNER_ENV.token]: "t", [RUNNER_ENV.relayUrl]: "http://x", [RUNNER_ENV.jobId]: "j" }),
    ).toThrow(/ws/);
  });
});

describe("resolveCloudCwd", () => {
  it("maps the empty PR cwd to the clone and blocks escapes", () => {
    expect(resolveCloudCwd("", "/w/repo")).toBe("/w/repo");
    expect(resolveCloudCwd("sub", "/w/repo")).toBe("/w/repo/sub");
    expect(() => resolveCloudCwd("../other", "/w/repo")).toThrow(/outside/);
  });
});
