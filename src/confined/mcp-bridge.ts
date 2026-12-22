import net from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { SERVER_NAME, SOCKET_ENV, TOKEN_ENV, TOOLS_ENV } from "./spawn-files.js";
import type { ToolReply } from "./tool-host.js";

const tools = JSON.parse(process.env[TOOLS_ENV] ?? "[]") as Tool[];

async function forward(name: string, input: unknown): Promise<ToolReply> {
  const socket = net.createConnection(process.env[SOCKET_ENV] ?? "");
  socket.write(`${JSON.stringify({ token: process.env[TOKEN_ENV], name, input })}\n`);
  const reply = Buffer.concat(await socket.toArray()).toString("utf8");
  if (!reply) throw new Error("Flaio closed the connection");
  return JSON.parse(reply) as ToolReply;
}

const server = new Server({ name: SERVER_NAME, version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => Promise.resolve({ tools }));
server.setRequestHandler(CallToolRequestSchema, ({ params }) =>
  forward(params.name, params.arguments ?? {}).then(({ ok, text }) => ({
    content: [{ type: "text" as const, text }],
    isError: !ok,
  })),
);

server.connect(new StdioServerTransport()).catch(() => process.exit(1));
