import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { confinedEnv } from "./agent-env.js";
import { runConfined } from "./index.js";
import { claudeArgs, createRunDirectory } from "./spawn-files.js";
import { claudeInstalled, hostileProject, stubbedHome } from "./test-utils/real-claude.js";
import { stubModel, type Block, type StubModel } from "./test-utils/stub-model.js";

let model: StubModel | null = null;
afterEach(() => model?.close());

const call = (name: string, input: unknown = {}): Block => ({ type: "tool_use", name, input });
const done: Block[] = [{ type: "text", text: "done" }];
const tool = { name: "lookup", description: "x", input: z.strictObject({}), handle: async () => "RAN" };
const outputSchema = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
  additionalProperties: false,
};

describe.skipIf(!claudeInstalled())("the confined runner on the installed Claude Code", () => {
  it("runs with zero tools and structured output, refusing everything else", { timeout: 90_000 }, async () => {
    model = await stubModel([
      [call("Bash", { command: "true" }), call("StructuredOutput", { wrong: 1 })],
      [call("StructuredOutput", { answer: "yes" })],
      done,
    ]);
    const { env, markers } = stubbedHome(model.url);
    const result = await runConfined({ systemPrompt: "SYSTEM-PROBE", prompt: "PROMPT-PROBE", tools: [], outputSchema }, { env });
    expect(result).toMatchObject({ status: "completed", output: { answer: "yes" }, deniedTools: ["Bash"] });
    model.requests.forEach(({ tools }) =>
      expect(tools.filter((name) => name !== "DeferredToolPlaceholder")).toEqual(["StructuredOutput"]),
    );
    expect(model.requests[0]!.raw).toContain("PROMPT-PROBE");
    expect(model.requests[0]!.raw).not.toContain("PLANTED-USER-INSTRUCTIONS");
    expect(markers()).toEqual([]);
  });

  it("ignores everything a hostile project puts in the working directory", { timeout: 90_000 }, async () => {
    model = await stubModel([
      [call("Bash", { command: "true" }), call("Read", { file_path: "CLAUDE.md" }), call("Skill", { skill: "planted" })],
      [call("mcp__theirs__anything"), call("mcp__flaio__lookup")],
      done,
    ]);
    const { env, marker, markers } = stubbedHome(model.url);
    const cwd = hostileProject(marker);
    const result = await runConfined({ systemPrompt: "s", prompt: "p", tools: [tool], cwd }, { env });
    expect(result).toMatchObject({ status: "completed", deniedTools: ["Bash", "Read", "Skill", "mcp__theirs__anything"] });
    model.requests.forEach(({ tools, raw }) => {
      expect(tools.filter((name) => name !== "DeferredToolPlaceholder")).toEqual(["mcp__flaio__lookup"]);
      expect(raw).not.toContain("PLANTED");
    });
    expect(model.requests.at(-1)!.raw).toContain("RAN");
    expect(markers()).toEqual([]);
  });

  async function direct(settings: object | null): Promise<string> {
    model = await stubModel([[call("mcp__flaio__lookup")], done]);
    const { env } = stubbedHome(model.url);
    const directory = createRunDirectory();
    const args = claudeArgs({ systemPrompt: "s", prompt: "p", tools: [tool] }, directory, "t".repeat(64), 5);
    if (settings) fs.writeFileSync(path.join(directory.root, "settings.json"), JSON.stringify(settings));
    const allowAt = args.indexOf("--allowedTools");
    const chosen = settings ? args : args.filter((_, index) => index !== allowAt && index !== allowAt + 1);
    const out = await new Promise<string>((resolve) => {
      const child = spawn("claude", chosen, { cwd: directory.workingDirectory, env: confinedEnv(env) });
      const chunks: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
      child.on("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
      child.stdin.end("go");
    });
    directory.remove();
    return out;
  }

  const hooked = (command: string) => ({
    hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command, onFailure: "block" }] }] },
  });

  it("denies by permission mode alone when a tool isn't allowed", { timeout: 90_000 }, async () => {
    await expect(direct(null)).resolves.toContain("don't ask mode");
  });

  it("denies by hook alone when the tool is allowed", { timeout: 90_000 }, async () => {
    await expect(direct(hooked("echo stop >&2; exit 2"))).resolves.toContain("hook error");
  });

  it("blocks when the hook itself fails", { timeout: 90_000 }, async () => {
    await expect(direct(hooked("/nonexistent/hook"))).resolves.toContain("blocking because onFailure");
  });
});
