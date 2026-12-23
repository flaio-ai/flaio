import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { nodeInvocation } from "../mcp/spawn-config.js";
import type { ConfinedRequest, ConfinedTool } from "./types.js";

export const SERVER_NAME = "flaio";
export const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";
export const TOOLS_ENV = "FLAIO_CONFINED_TOOLS";
export const SOCKET_ENV = "FLAIO_CONFINED_SOCKET";
export const TOKEN_ENV = "FLAIO_CONFINED_TOKEN";

const SOCKET_PATH_LIMIT = 100;
const here = path.dirname(fileURLToPath(import.meta.url));

export const agentToolName = (name: string): string => `mcp__${SERVER_NAME}__${name}`;

export const expectedTools = ({ tools, outputSchema }: ConfinedRequest): string[] => [
  ...tools.map((tool) => agentToolName(tool.name)),
  ...(outputSchema ? [STRUCTURED_OUTPUT_TOOL] : []),
];

export function scriptPath(name: string): string {
  const candidates = [".js", ".ts"].map((extension) => path.join(here, `${name}${extension}`));
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error(`Flaio is missing its ${name} script`);
  return found;
}

export interface RunDirectory {
  root: string;
  workingDirectory: string;
  socketPath: string;
  remove: () => void;
}

const privateDir = (parent: string): string => fs.mkdtempSync(path.join(parent, "flaio-run-"));

export function createRunDirectory(): RunDirectory {
  const root = fs.realpathSync(privateDir(os.tmpdir()));
  const workingDirectory = path.join(root, "work");
  fs.mkdirSync(workingDirectory, { mode: 0o700 });
  const fits = path.join(root, "tools.sock").length < SOCKET_PATH_LIMIT;
  const socketRoot = fits ? root : privateDir("/tmp");
  return {
    root,
    workingDirectory,
    socketPath: path.join(socketRoot, "tools.sock"),
    remove: () => [...new Set([root, socketRoot])].forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })),
  };
}

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

export function settingsFor(allowed: readonly string[]): Record<string, unknown> {
  const hook = nodeInvocation(scriptPath("deny-hook"));
  const command = [hook.command, ...hook.args, ...allowed].map(shellQuote).join(" ");
  return {
    hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command, timeout: 30, onFailure: "block" }] }] },
  };
}

const manifestOf = (tools: readonly ConfinedTool[]): string =>
  JSON.stringify(tools.map(({ name, description, input }) => ({ name, description, inputSchema: z.toJSONSchema(input) })));

export function mcpConfigFor(tools: readonly ConfinedTool[], socketPath: string, token: string): Record<string, unknown> {
  const { command, args } = nodeInvocation(scriptPath("mcp-bridge"));
  const env = { [TOOLS_ENV]: manifestOf(tools), [SOCKET_ENV]: socketPath, [TOKEN_ENV]: token };
  return { mcpServers: { [SERVER_NAME]: { command, args, env } } };
}

function writePrivate(file: string, value: unknown): string {
  fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  return file;
}

export function claudeArgs(request: ConfinedRequest, directory: RunDirectory, token: string, maxTurns: number): string[] {
  const allowed = expectedTools(request);
  const settings = writePrivate(path.join(directory.root, "settings.json"), settingsFor(allowed));
  const mcp = request.tools.length
    ? [
        `--mcp-config=${writePrivate(path.join(directory.root, "mcp.json"), mcpConfigFor(request.tools, directory.socketPath, token))}`,
        "--allowedTools",
        request.tools.map((tool) => agentToolName(tool.name)).join(","),
      ]
    : [];
  return [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--tools",
    "",
    "--restricted",
    "--strict-mcp-config",
    "--setting-sources",
    "",
    "--permission-mode",
    "dontAsk",
    "--permission-prompts",
    "none",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--max-turns",
    String(maxTurns),
    "--system-prompt",
    request.systemPrompt,
    "--settings",
    settings,
    ...(request.outputSchema ? ["--json-schema", JSON.stringify(request.outputSchema)] : []),
    ...(request.model ? [`--model=${request.model}`] : []),
    ...mcp,
  ];
}
