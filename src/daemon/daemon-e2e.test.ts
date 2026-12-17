// The daemon's socket + ObservedSessions with the real hook scripts, as
// Claude Code would run them. No relay: the "relay" is the sent-messages list.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installHookScripts } from "../agents/sideband/hook-scripts.js";
import type { CliToRelayMsg } from "../relay/relay-protocol.js";
import { ObservedSessions } from "./observed-sessions.js";
import { DaemonSocketServer, isSocketLive } from "./socket-server.js";

let root: string;
let sock: string;
let scripts: { hookPath: string; rpcPath: string };
let server: DaemonSocketServer;
let sessions: ObservedSessions;
let sent: CliToRelayMsg[];

function runHook(cmd: string, args: string[], payload: object, extraEnv: Record<string, string> = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(cmd, args, {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, FLAIO_DAEMON_SOCKET: sock, CLAUDE_PID: String(process.pid), ...extraEnv },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

function lastAttention(): Extract<CliToRelayMsg, { type: "cli_session_attention" }> | undefined {
  return sent.filter((m): m is Extract<CliToRelayMsg, { type: "cli_session_attention" }> => m.type === "cli_session_attention").at(-1);
}

async function waitFor(check: () => boolean, ms = 4000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

const payload = { session_id: "c-e2e", cwd: "/w", transcript_path: "/nonexistent.jsonl" };

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "fd-"));
  sock = path.join(root, "run", "d.sock");
  scripts = await installHookScripts(path.join(root, "hooks"));
  sent = [];
  sessions = new ObservedSessions({
    send: (m) => {
      sent.push(m);
      return true;
    },
    relayReady: () => true,
    now: () => Date.now(),
    isAlive: () => true,
    readTranscript: async (_p, offset) => ({ events: [], metadata: {}, offset }),
    gitInfo: async () => ({ branch: null, remoteUrl: null }),
    toolsAvailable: false,
    answerPolicy: () => ({ ownUid: "u", allowTeammateTextAnswers: false }),
    teamSharing: () => ({ allowTeammateTextAnswers: false, shareTerminalWithTeam: true }),
  });
  server = new DaemonSocketServer({ socketPath: sock, onRequest: (msg, conn) => sessions.handleHook(msg, conn) });
  await server.start();
});

afterEach(async () => {
  sessions.shutdown();
  await server.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("daemon end to end", () => {
  it("refuses to start a second daemon on a live socket", async () => {
    expect(await isSocketLive(sock)).toBe(true);
    const second = new DaemonSocketServer({ socketPath: sock, onRequest: () => {} });
    await expect(second.start()).rejects.toThrow(/already listening/);
  });

  it("observes events from relay-hook.sh", async () => {
    await runHook(scripts.hookPath, ["SessionStart"], { ...payload, source: "startup" });
    await waitFor(() => sent.some((m) => m.type === "cli_register_session"));
    expect(sessions.flaioIdFor("c-e2e")).not.toBeNull();
  });

  it("permission: a web allow reaches Claude as the hook's decision", async () => {
    const hook = runHook(process.execPath, [scripts.rpcPath, "permission"], { ...payload, tool_name: "Bash", tool_input: { command: "touch x" } });
    await waitFor(() => (lastAttention()?.attention.length ?? 0) === 1);
    const item = lastAttention()?.attention[0];
    const sessionId = sessions.flaioIdFor("c-e2e") ?? "";
    sessions.handleRelayMessage({
      type: "relay_answer_attention",
      sessionId,
      requestId: item?.requestId ?? "",
      answer: { type: "allow" },
      answeredBy: { uid: "u", name: "Ana" },
    });
    const r = await hook;
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
  });

  it("permission: with no answer the hook times out quietly and the item goes away", async () => {
    const r = await runHook(
      process.execPath,
      [scripts.rpcPath, "permission"],
      { ...payload, tool_name: "Bash", tool_input: { command: "ls" } },
      { FLAIO_HOOK_PERMISSION_MS: "400" },
    );
    expect(r).toMatchObject({ code: 0, stdout: "" });
    await waitFor(() => lastAttention()?.attention.length === 0);
  });

  it("permission: the local answer (PostToolUse) releases the waiting hook at once", async () => {
    const hook = runHook(process.execPath, [scripts.rpcPath, "permission"], { ...payload, tool_name: "Bash", tool_input: { command: "ls" } });
    await waitFor(() => (lastAttention()?.attention.length ?? 0) === 1);
    const started = Date.now();
    await runHook(scripts.hookPath, ["PostToolUse"], { ...payload, tool_name: "Bash", tool_input: { command: "ls" } });
    const r = await hook;
    expect(r).toMatchObject({ code: 0, stdout: "" });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("Stop continuation: the web reply wakes the session through the rewake waiter", async () => {
    const hook = runHook(process.execPath, [scripts.rpcPath, "await-reply"], { ...payload, last_assistant_message: "What's your favourite colour?" });
    await waitFor(() => (lastAttention()?.attention.length ?? 0) === 1);
    const item = lastAttention()?.attention[0];
    sessions.handleRelayMessage({
      type: "relay_answer_attention",
      sessionId: sessions.flaioIdFor("c-e2e") ?? "",
      requestId: item?.requestId ?? "",
      answer: { type: "text", text: "Blue." },
      answeredBy: { uid: "u", name: null },
    });
    const r = await hook;
    expect(r.code).toBe(2);
    expect(r.stderr.trim()).toBe("[Flaio reply from the user] Blue.");
  });

  it("SessionStart context reaches Claude with the framing", async () => {
    const r = await runHook(process.execPath, [scripts.rpcPath, "session-start"], { ...payload, source: "startup" }, { FLAIO_HOOK_SESSION_START_MS: "3000" });
    const out = JSON.parse(r.stdout) as { hookSpecificOutput: { additionalContext: string } };
    expect(out.hookSpecificOutput.additionalContext).toContain("Flaio is connected to this session");
  }, 10_000);
});
