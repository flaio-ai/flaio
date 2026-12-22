import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { runConfined } from "./index.js";
import { isSupportedVersion } from "./version.js";
import { fakeClaude, type Scenario } from "./test-utils/fake-claude.js";
import type { ConfinedRequest, ConfinedTool } from "./types.js";

const lookup = (handle = vi.fn(async () => "DATA")): ConfinedTool & { handle: typeof handle } => ({
  name: "lookup",
  description: "look up",
  input: z.strictObject({ id: z.string() }),
  handle,
});

async function run(
  scenario: Omit<Scenario, "record">,
  request: Partial<ConfinedRequest> = {},
  env: NodeJS.ProcessEnv = process.env,
) {
  const fake = fakeClaude();
  const result = await runConfined(
    { systemPrompt: "system", prompt: JSON.stringify({ record: fake.record, ...scenario }), tools: [], ...request },
    { command: fake.command, env },
  );
  const record = fs.existsSync(fake.record) ? JSON.parse(fs.readFileSync(fake.record, "utf8")) : null;
  return { result, record };
}

const LOOKUP = "mcp__flaio__lookup";
const FORBIDDEN = ["Bash", "Write", "Edit", "Read", "WebFetch", "WebSearch", "Agent", "mcp__flaio__propose_memory"];

describe("starting", () => {
  it.each([
    ["2.1.355", true],
    ["2.1.356", true],
    ["2.2.0", true],
    ["3.0.0", true],
    ["2.1.354", false],
    ["2.0.999", false],
    ["banana", false],
  ])("reads version %s", (version, supported) => {
    expect(isSupportedVersion(version)).toBe(supported);
  });

  it("refuses an old Claude Code, a missing one and Windows", async () => {
    const request = { systemPrompt: "s", prompt: "p", tools: [] };
    const old = await runConfined(request, { command: fakeClaude("2.1.100").command });
    expect(old).toMatchObject({ status: "refused", reason: expect.stringContaining("2.1.100 is installed") });
    const missing = await runConfined(request, { command: "/nonexistent/claude" });
    expect(missing).toMatchObject({ status: "refused", reason: expect.stringContaining("wasn't found") });
    const windows = await runConfined(request, { platform: "win32" });
    expect(windows).toMatchObject({ status: "refused", reason: "This needs macOS or Linux." });
  });

  it("gives the agent no built-in tools and nothing of the user's", async () => {
    const env = {
      ...process.env,
      GH_TOKEN: "gh",
      SSH_AUTH_SOCK: "/tmp/agent",
      FLAIO_HOOK_SOCKET: "/tmp/hook",
      AWS_SECRET_ACCESS_KEY: "aws",
      NODE_OPTIONS: "--require /tmp/evil",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector",
      ANTHROPIC_API_KEY: "provider",
    };
    const { record } = await run({}, { tools: [lookup()] }, env);
    const flag = (name: string) => record.argv[record.argv.indexOf(name) + 1];
    expect(flag("--tools")).toBe("");
    expect(flag("--permission-mode")).toBe("dontAsk");
    expect(flag("--setting-sources")).toBe("");
    expect(flag("--allowedTools")).toBe(LOOKUP);
    expect(record.argv).toEqual(expect.arrayContaining(["--restricted", "--strict-mcp-config", "--no-session-persistence"]));
    expect(record.settings.hooks.PreToolUse[0]).toMatchObject({ matcher: "*", hooks: [{ onFailure: "block" }] });
    ["GH_TOKEN", "SSH_AUTH_SOCK", "FLAIO_HOOK_SOCKET", "AWS_SECRET_ACCESS_KEY", "NODE_OPTIONS", "OTEL_EXPORTER_OTLP_ENDPOINT"].forEach(
      (name) => expect(record.env).not.toHaveProperty(name),
    );
    expect(record.env).toMatchObject({ ANTHROPIC_API_KEY: "provider", CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" });
    expect(path.basename(record.cwd)).toBe("work");
    expect(fs.existsSync(path.dirname(record.cwd))).toBe(false);
  });

  it("uses a caller's working directory without changing what the agent is given", async () => {
    const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flaio-cwd-")));
    const { record } = await run({}, { cwd, tools: [lookup()] });
    expect(record.cwd).toBe(cwd);
    expect(record.argv[record.argv.indexOf("--setting-sources") + 1]).toBe("");
    expect(record.argv).not.toContain("--add-dir");
    expect(record.argv.join(" ")).not.toContain(cwd);
    expect(fs.existsSync(cwd)).toBe(true);
    expect(fs.readdirSync(cwd)).toEqual([]);
  });

  it.each([
    ["an extra tool", { tools: [LOOKUP, "Bash"] }],
    ["a missing tool", { tools: [] }],
    ["another MCP server", { mcp_servers: [{ name: "flaio", status: "connected" }, { name: "managed", status: "connected" }] }],
    ["tools that never connected", { mcp_servers: [{ name: "flaio", status: "failed" }] }],
    ["another permission mode", { permissionMode: "bypassPermissions" }],
    ["a skill", { skills: ["deploy"] }],
    ["a plugin from outside", { plugins: [{ source: "thing@market" }] }],
    ["an old version", { claude_code_version: "2.0.0" }],
  ])("serves nothing and refuses on %s", async (_, init) => {
    const tool = lookup();
    const { result } = await run({ init, calls: [{ name: LOOKUP, input: { id: "1" }, serve: true }] }, { tools: [tool] });
    expect(result).toMatchObject({ status: "refused", reason: expect.stringContaining("couldn't confine") });
    expect(tool.handle).not.toHaveBeenCalled();
  });
});

describe("a running agent", () => {
  it("reaches the given tools, and every other attempt is denied and recorded", async () => {
    const tool = lookup();
    const calls = [...FORBIDDEN.map((name) => ({ name })), { name: LOOKUP, input: { id: "1" }, serve: true }];
    const { result, record } = await run({ calls }, { tools: [tool] });
    expect(result).toMatchObject({ status: "completed", text: "done", model: "fake-model", deniedTools: FORBIDDEN });
    FORBIDDEN.forEach((name) => expect(record.hook[name]).toBe(2));
    expect(record.hook.malformed).toBe(2);
    expect(record.hook[LOOKUP]).toBe(0);
    expect(record.listed).toEqual(["lookup"]);
    expect(record.replies).toEqual([{ name: "lookup", content: [{ type: "text", text: "DATA" }], isError: false }]);
    expect(tool.handle).toHaveBeenCalledWith({ id: "1" }, { deniedAttempts: FORBIDDEN.length });
  });

  it("rejects input the tool doesn't declare and reports a failing tool without crashing", async () => {
    const tool = lookup(vi.fn(async () => Promise.reject(new Error("Sentry is down"))));
    const calls = [
      { name: LOOKUP, input: { id: "1", url: "http://x" }, serve: true },
      { name: LOOKUP, input: { id: "1" }, serve: true },
    ];
    const { record } = await run({ calls }, { tools: [tool] });
    expect(record.replies[0]).toMatchObject({ isError: true });
    expect(record.replies[1]).toMatchObject({ isError: true, content: [{ text: "Sentry is down" }] });
    expect(tool.handle).toHaveBeenCalledTimes(1);
  });

  it("returns structured output with no tools at all", async () => {
    const outputSchema = { type: "object", properties: { answer: { type: "string" } } };
    const { result, record } = await run({ result: { structured_output: { answer: "yes" } } }, { outputSchema });
    expect(result).toMatchObject({ status: "completed", output: { answer: "yes" } });
    expect(record.mcp).toBeNull();
    expect(record.argv).not.toContain("--allowedTools");
    expect(record.hook.malformed).toBe(2);
  });

  it.each([
    ["timeout", { hang: true }, { timeoutMs: 1500 }],
    ["output_limit", { noise: 5000 }, { maxOutputBytes: 1000 }],
  ])("stops on %s", async (reason, scenario, limits) => {
    const { result } = await run(scenario, { limits });
    expect(result).toMatchObject({ status: "failed", reason });
  });

  it("stops when the caller aborts", async () => {
    const { result } = await run({ hang: true }, { signal: AbortSignal.timeout(1500) });
    expect(result).toMatchObject({ status: "failed", reason: "aborted" });
  });

  it("reports a run that used all its turns and one the provider refused", async () => {
    const turns = await run({ result: { subtype: "error_max_turns", is_error: true } });
    expect(turns.result).toMatchObject({ status: "failed", reason: "turns" });
    const refused = await run({ result: { is_error: true, result: "Invalid API key" } });
    expect(refused.result).toMatchObject({ status: "failed", reason: "agent_error", detail: "Invalid API key" });
  });
});
