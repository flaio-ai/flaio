import { timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import { createInterface } from "node:readline";
import type { ConfinedTool } from "./types.js";
import type { RunStateStore } from "./run-state.js";

export interface ToolReply {
  ok: boolean;
  text: string;
}

interface Call {
  token?: unknown;
  name?: unknown;
  input?: unknown;
}

const MAX_CALL_BYTES = 1024 * 1024;

function parseCall(line: string): Call {
  try {
    return JSON.parse(line) as Call;
  } catch {
    return {};
  }
}

function sameToken(given: unknown, token: string): boolean {
  if (typeof given !== "string") return false;
  const [left, right] = [Buffer.from(given), Buffer.from(token)];
  return left.length === right.length && timingSafeEqual(left, right);
}

const refused = (text: string): ToolReply => ({ ok: false, text });

async function answer(call: Call, tools: readonly ConfinedTool[], state: RunStateStore): Promise<ToolReply> {
  const tool = tools.find((candidate) => candidate.name === call.name);
  if (!tool) return refused("No such tool");
  await state.getState().admit(tool.name);
  const input = tool.input.safeParse(call.input);
  if (!input.success) return refused(`Invalid input: ${input.error.issues.map((issue) => issue.message).join("; ")}`);
  return tool
    .handle(input.data, { deniedAttempts: state.getState().denied.length })
    .then((text) => ({ ok: true, text }))
    .catch((error: unknown) => refused(error instanceof Error ? error.message : "The tool failed"));
}

function serve(socket: net.Socket, token: string, tools: readonly ConfinedTool[], state: RunStateStore): void {
  socket.on("error", () => socket.destroy());
  const lines = createInterface({ input: socket });
  lines.on("error", () => socket.destroy());
  socket.on("data", () => {
    if (socket.bytesRead > MAX_CALL_BYTES) socket.destroy();
  });
  lines.once("line", (line) => {
    const call = parseCall(line);
    if (!sameToken(call.token, token)) {
      socket.destroy();
      return;
    }
    answer(call, tools, state)
      .then((reply) => socket.end(JSON.stringify(reply)))
      .catch(() => socket.destroy());
  });
}

export function startToolHost(
  socketPath: string,
  token: string,
  tools: readonly ConfinedTool[],
  state: RunStateStore,
): Promise<() => void> {
  const server = net.createServer((socket) => serve(socket, token, tools, state));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      fs.chmodSync(socketPath, 0o600);
      resolve(() => void server.close());
    });
  });
}
