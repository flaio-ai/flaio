import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface FakeRun {
  output?: unknown;
  tool?: string;
  hang?: boolean;
  stubborn?: boolean;
  fail?: boolean;
  init?: Record<string, unknown>;
}

export const NOT_KNOWN = { status: "not_known", answer: "", cites: [], needRefs: [], proposals: [] };

export const scripted = (run: FakeRun): string => `SCENARIO:${JSON.stringify(run)}`;

const PROGRAM = `
const fs = require("node:fs");
const argv = process.argv.slice(2);
if (argv[0] === "--version") { console.log(VERSION + " (Claude Code)"); process.exit(0); }
const prompt = fs.readFileSync(0, "utf8");
const line = prompt.split("\\n").find((l) => l.startsWith("SCENARIO:"));
const run = line ? JSON.parse(line.slice("SCENARIO:".length)) : PROBE;
if (run.stubborn) process.on("SIGTERM", () => {});
fs.appendFileSync(RECORD, JSON.stringify({ argv, prompt, pid: process.pid, cwd: process.cwd() }) + "\\n");
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
emit({ type: "system", subtype: "init", tools: ["StructuredOutput"], mcp_servers: [], permissionMode: "dontAsk",
  slash_commands: [], skills: [], plugins: [], claude_code_version: VERSION, model: "fake", ...run.init });
if (run.hang) { setInterval(() => {}, 1000); } else {
  if (run.tool) emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "t", name: run.tool, input: {} }] } });
  emit({ type: "result", subtype: run.fail ? "error_during_execution" : "success", is_error: Boolean(run.fail),
    result: run.fail ? "boom" : "done", structured_output: run.output ?? NOT_KNOWN });
}
`;

export function fakeAnswerer(probe: FakeRun = {}, version = "2.1.355") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-fake-answerer-"));
  const command = path.join(dir, "claude");
  const record = path.join(dir, "runs.jsonl");
  const constants = [
    `const VERSION = ${JSON.stringify(version)};`,
    `const RECORD = ${JSON.stringify(record)};`,
    `const PROBE = ${JSON.stringify(probe)};`,
    `const NOT_KNOWN = ${JSON.stringify(NOT_KNOWN)};`,
  ].join("\n");
  fs.writeFileSync(command, `#!${process.execPath}\n${constants}\n${PROGRAM}`, { mode: 0o755 });
  const runs = (): { argv: string[]; prompt: string; pid: number; cwd: string }[] =>
    fs.existsSync(record)
      ? fs.readFileSync(record, "utf8").trim().split("\n").map((entry) => JSON.parse(entry))
      : [];
  return { command, runs };
}
