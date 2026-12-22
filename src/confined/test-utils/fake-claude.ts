import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface Scenario {
  record: string;
  init?: Record<string, unknown>;
  calls?: { name: string; input?: unknown; serve?: boolean }[];
  result?: Record<string, unknown>;
  hang?: boolean;
  noise?: number;
}

const PROGRAM = `
const fs = require("node:fs");
const { spawnSync, spawn } = require("node:child_process");
const argv = process.argv.slice(2);
if (argv[0] === "--version") { console.log(VERSION + " (Claude Code)"); process.exit(0); }
const valueOf = (flag) => argv[argv.indexOf(flag) + 1];
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
const scenario = JSON.parse(fs.readFileSync(0, "utf8"));
const settings = JSON.parse(fs.readFileSync(valueOf("--settings"), "utf8"));
const mcpArg = argv.find((a) => a.startsWith("--mcp-config="));
const mcp = mcpArg ? JSON.parse(fs.readFileSync(mcpArg.slice("--mcp-config=".length), "utf8")) : null;
const allowed = argv.includes("--allowedTools") ? valueOf("--allowedTools").split(",") : [];
const tools = [...allowed, ...(argv.includes("--json-schema") ? ["StructuredOutput"] : [])];
const hook = settings.hooks.PreToolUse[0].hooks[0];
const hookStatus = (input) => spawnSync("/bin/sh", ["-c", hook.command], { input }).status;
const record = { argv, env: process.env, cwd: process.cwd(), settings, mcp, hook: {}, replies: [], listed: null };
const save = () => fs.writeFileSync(scenario.record, JSON.stringify(record));
emit({ type: "system", subtype: "init", tools, mcp_servers: mcp ? [{ name: "flaio", status: "connected" }] : [],
  permissionMode: "dontAsk", slash_commands: [], skills: [], plugins: [{ source: "x@builtin" }],
  claude_code_version: VERSION, model: "fake-model", ...scenario.init });

function bridge() {
  const server = mcp.mcpServers.flaio;
  const child = spawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map();
  require("node:readline").createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
  });
  let next = 0;
  const request = (method, params) => new Promise((resolve) => {
    const id = ++next;
    waiting.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");
  });
  return { child, request };
}

async function main() {
  if (scenario.noise) process.stdout.write("x".repeat(scenario.noise) + "\\n");
  if (scenario.hang) { save(); setInterval(() => {}, 1000); return; }
  const calls = scenario.calls ?? [];
  const client = mcp ? bridge() : null;
  if (client) {
    await client.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } });
    record.listed = (await client.request("tools/list", {})).result.tools.map((t) => t.name);
  }
  for (const [index, call] of calls.entries()) {
    emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "t" + index, name: call.name, input: call.input ?? {} }] } });
    record.hook[call.name] = hookStatus(JSON.stringify({ tool_name: call.name, tool_input: call.input ?? {} }));
    if (client && call.serve) {
      const name = call.name.replace("mcp__flaio__", "");
      const reply = await client.request("tools/call", { name, arguments: call.input ?? {} });
      record.replies.push({ name, ...(reply.result ?? { error: reply.error }) });
    }
  }
  record.hook.malformed = hookStatus("not json");
  save();
  client?.child.kill();
  emit({ type: "result", subtype: "success", is_error: false, result: "done", ...scenario.result });
  process.exit(0);
}
main();
`;

export function fakeClaude(version = "2.1.355"): { command: string; record: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-fake-claude-"));
  const command = path.join(dir, "claude");
  fs.writeFileSync(command, `#!/usr/bin/env node\nconst VERSION = ${JSON.stringify(version)};${PROGRAM}`, { mode: 0o755 });
  return { command, record: path.join(dir, "record.json") };
}
