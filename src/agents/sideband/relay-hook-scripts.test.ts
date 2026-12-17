// relay-hook.sh and relay-hook-rpc.mjs, run for real against temp dirs and a
// fake daemon socket. Nothing here touches the real HOME.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installHookScripts } from "./hook-scripts.js";

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

let root: string;
let hookPath: string;
let rpcPath: string;
let sockPath: string;
let servers: net.Server[] = [];

function baseEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: path.join(root, "home"),
    FLAIO_DAEMON_SOCKET: sockPath,
    CLAUDE_PID: "4242",
    ...extra,
  };
}

function run(cmd: string, args: string[], input: string, env: NodeJS.ProcessEnv): Promise<RunResult> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr, ms: Date.now() - started }));
    // The hook may exit before reading stdin (that is the fall-through these tests check), so a
    // broken pipe on stdin is expected and must not fail the run.
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  });
}

/** A fake daemon: records request lines and answers with `respond`. */
function fakeDaemon(
  socketPath: string,
  respond: (msg: Record<string, unknown>, socket: net.Socket) => void = (_m, s) => s.end(),
): Promise<Record<string, unknown>[]> & { received: Record<string, unknown>[] } {
  const received: Record<string, unknown>[] = [];
  const server = net.createServer((socket) => {
    let buf = "";
    socket.on("data", (d) => {
      buf += d.toString();
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const msg = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
      received.push(msg);
      respond(msg, socket);
    });
    socket.on("error", () => {});
  });
  servers.push(server);
  const ready = new Promise<Record<string, unknown>[]>((resolve) => server.listen(socketPath, () => resolve(received)));
  return Object.assign(ready, { received });
}

async function waitFor(check: () => boolean, ms = 2000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

beforeEach(async () => {
  // Short path: unix socket paths are limited to ~104 bytes.
  root = fs.mkdtempSync(path.join(os.tmpdir(), "fh-"));
  fs.mkdirSync(path.join(root, "home"));
  sockPath = path.join(root, "d.sock");
  const scripts = await installHookScripts(path.join(root, "hooks"));
  hookPath = scripts.hookPath;
  rpcPath = scripts.rpcPath;
});

afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  servers = [];
  fs.rmSync(root, { recursive: true, force: true });
});

const START = JSON.stringify({ session_id: "s-1", cwd: "/w", transcript_path: "/t.jsonl", hook_event_name: "SessionStart", source: "startup" });

describe("relay-hook.sh", () => {
  it("falls through at once when no daemon is running and the session is not a Flaio tab's", async () => {
    const r = await run(hookPath, ["PreToolUse"], START, baseEnv());
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.ms).toBeLessThan(1500);
  });

  it("writes a Flaio tab's own events to its sideband file and claims the dir on SessionStart", async () => {
    const dir = path.join(root, "sb");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "events.jsonl"), "");
    const daemon = fakeDaemon(sockPath);
    await daemon;
    await run(hookPath, ["SessionStart"], START, baseEnv({ FLAIO_SIDEBAND_DIR: dir }));
    expect(fs.readFileSync(path.join(dir, "owner.pid"), "utf-8").trim()).toBe("4242");
    const lines = fs.readFileSync(path.join(dir, "events.jsonl"), "utf-8").trim().split("\n");
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ hook: "SessionStart", session_id: "s-1" });
    expect(daemon.received).toEqual([]);
  });

  it("sends a nested claude (inherited sideband dir, other pid) to the daemon, not into the tab", async () => {
    const dir = path.join(root, "sb");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "events.jsonl"), "");
    fs.writeFileSync(path.join(dir, "owner.pid"), "1111\n");
    const daemon = fakeDaemon(sockPath);
    await daemon;
    const r = await run(
      hookPath,
      ["SessionStart"],
      START,
      baseEnv({ FLAIO_SIDEBAND_DIR: dir, FLAIO_SESSION_ID: "session-3", CLAUDE_CODE_ENTRYPOINT: "cli" }),
    );
    expect(r.code).toBe(0);
    await waitFor(() => daemon.received.length === 1);
    expect(daemon.received[0]).toMatchObject({
      v: 1,
      type: "event",
      hook: "SessionStart",
      claudePid: 4242,
      entrypoint: "cli",
      flaioParentSessionId: "session-3",
      payload: { session_id: "s-1" },
    });
    expect(fs.readFileSync(path.join(dir, "events.jsonl"), "utf-8")).toBe("");
    expect(fs.readFileSync(path.join(dir, "owner.pid"), "utf-8").trim()).toBe("1111");
  });

  it("drops summary runs (FLAIO_SUMMARY_RUN=1)", async () => {
    const daemon = fakeDaemon(sockPath);
    await daemon;
    await run(hookPath, ["Stop"], START, baseEnv({ FLAIO_SUMMARY_RUN: "1" }));
    await new Promise((r) => setTimeout(r, 100));
    expect(daemon.received).toEqual([]);
  });

  it("without nc, forwards through the rpc helper with the baked-in node, not a node from PATH", async () => {
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    ["cat", "tr", "dirname"].forEach((tool) => {
      const found = ["/bin", "/usr/bin"].map((d) => path.join(d, tool)).find((p) => fs.existsSync(p));
      if (found) fs.symlinkSync(found, path.join(bin, tool));
    });
    const marker = path.join(root, "path-node-ran");
    fs.writeFileSync(path.join(bin, "node"), `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
    expect(fs.readFileSync(hookPath, "utf-8")).toContain(`'${process.execPath}' "$rpc" forward`);

    const daemon = fakeDaemon(sockPath);
    await daemon;
    await run(hookPath, ["Stop"], START, baseEnv({ PATH: bin }));
    await waitFor(() => daemon.received.length === 1);
    expect(daemon.received[0]).toMatchObject({ type: "event", hook: "Stop" });
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("strips shell metacharacters from env values it embeds", async () => {
    const daemon = fakeDaemon(sockPath);
    await daemon;
    await run(hookPath, ["Stop"], START, baseEnv({ CLAUDE_CODE_ENTRYPOINT: 'cli","x":"y', CLAUDE_PID: "12;rm" }));
    await waitFor(() => daemon.received.length === 1);
    expect(daemon.received[0]).toMatchObject({ entrypoint: "clixy", claudePid: 12 });
  });
});

describe("relay-hook-rpc.mjs", () => {
  it("exits 0 with no output when no daemon is running", async () => {
    for (const mode of ["session-start", "permission", "await-reply"]) {
      const r = await run(process.execPath, [rpcPath, mode], START, baseEnv());
      expect(r).toMatchObject({ code: 0, stdout: "" });
    }
  });

  it("session-start prints the daemon's additionalContext", async () => {
    const daemon = fakeDaemon(sockPath, (_m, s) => s.end(JSON.stringify({ v: 1, type: "context", additionalContext: "# Flaio\nhello" }) + "\n"));
    await daemon;
    const r = await run(process.execPath, [rpcPath, "session-start"], START, baseEnv());
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "# Flaio\nhello" } });
    expect(daemon.received[0]).toMatchObject({ type: "session_start", claudePid: 4242 });
  });

  it("session-start gives up within its budget when the daemon is slow", async () => {
    const daemon = fakeDaemon(sockPath, () => {});
    await daemon;
    const r = await run(process.execPath, [rpcPath, "session-start"], START, baseEnv({ FLAIO_HOOK_SESSION_START_MS: "300" }));
    expect(r).toMatchObject({ code: 0, stdout: "" });
    expect(r.ms).toBeLessThan(2500);
  });

  it("permission prints allow (with updatedInput) for its own request id", async () => {
    const daemon = fakeDaemon(sockPath, (m, s) =>
      s.end(
        JSON.stringify({ v: 1, type: "permission_decision", requestId: "other", behavior: "deny", message: "no" }) +
          "\n" +
          JSON.stringify({ v: 1, type: "permission_decision", requestId: m.requestId, behavior: "allow", updatedInput: { answers: { Q: "A" } } }) +
          "\n",
      ),
    );
    await daemon;
    const payload = JSON.stringify({ session_id: "s-1", tool_name: "AskUserQuestion", tool_input: { questions: [] } });
    const r = await run(process.execPath, [rpcPath, "permission"], payload, baseEnv());
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: { answers: { Q: "A" } } } },
    });
    expect(String(daemon.received[0]?.requestId)).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("permission prints deny with the message", async () => {
    const daemon = fakeDaemon(sockPath, (m, s) =>
      s.end(JSON.stringify({ v: 1, type: "permission_decision", requestId: m.requestId, behavior: "deny", message: "Denied by Ana" }) + "\n"),
    );
    await daemon;
    const r = await run(process.execPath, [rpcPath, "permission"], START, baseEnv());
    expect(JSON.parse(r.stdout).hookSpecificOutput.decision).toEqual({ behavior: "deny", message: "Denied by Ana" });
  });

  it("permission leaves it to the local dialog on 'local', on close and on timeout", async () => {
    const daemon = fakeDaemon(sockPath, (m, s) => s.end(JSON.stringify({ v: 1, type: "permission_decision", requestId: m.requestId, behavior: "local" }) + "\n"));
    await daemon;
    expect(await run(process.execPath, [rpcPath, "permission"], START, baseEnv())).toMatchObject({ code: 0, stdout: "" });
    await new Promise<void>((r) => servers.pop()?.close(() => r()));

    const silent = fakeDaemon(sockPath, () => {});
    await silent;
    const r = await run(process.execPath, [rpcPath, "permission"], START, baseEnv({ FLAIO_HOOK_PERMISSION_MS: "300" }));
    expect(r).toMatchObject({ code: 0, stdout: "" });
  });

  it("permission in a Flaio tab uses the app's hooks.sock, as the old hook.ts did", async () => {
    const dir = path.join(root, "sb");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "owner.pid"), "4242\n");
    const appSock = path.join(root, "a.sock");
    const app = fakeDaemon(appSock, (_m, s) => s.end(JSON.stringify({ type: "permission_reply", payload: { allowed: false, message: "Denied in Slack" } }) + "\n"));
    await app;
    const daemon = fakeDaemon(sockPath);
    await daemon;
    const payload = JSON.stringify({ session_id: "s-1", tool_name: "Bash", tool_input: { command: "ls" }, cwd: "/w" });
    const r = await run(process.execPath, [rpcPath, "permission"], payload, baseEnv({ FLAIO_SIDEBAND_DIR: dir, FLAIO_HOOK_SOCKET: appSock }));
    expect(JSON.parse(r.stdout).hookSpecificOutput.decision).toEqual({ behavior: "deny", message: "Denied in Slack" });
    expect(app.received[0]).toMatchObject({ type: "permission_request", payload: { toolName: "Bash", sessionId: "s-1" } });
    expect(daemon.received).toEqual([]);
  });

  it("notification in a Flaio tab goes to the app's hooks.sock, as the old notification-hook.ts did; elsewhere it does nothing", async () => {
    const dir = path.join(root, "sb");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "owner.pid"), "4242\n");
    const appSock = path.join(root, "a.sock");
    const app = fakeDaemon(appSock, (_m, s) => s.end(JSON.stringify({ type: "ack", payload: {} }) + "\n"));
    await app;
    const payload = JSON.stringify({ session_id: "s-1", cwd: "/w", message: "Done: tests pass", title: "Claude" });
    const r = await run(process.execPath, [rpcPath, "notification"], payload, baseEnv({ FLAIO_SIDEBAND_DIR: dir, FLAIO_HOOK_SOCKET: appSock }));
    expect(r).toMatchObject({ code: 0, stdout: "" });
    expect(app.received).toEqual([
      { type: "notification", payload: { sessionId: "s-1", cwd: "/w", message: "Done: tests pass", title: "Claude" } },
    ]);

    const outside = await run(process.execPath, [rpcPath, "notification"], payload, baseEnv({ FLAIO_HOOK_SOCKET: appSock }));
    expect(outside).toMatchObject({ code: 0, stdout: "" });
    expect(app.received).toHaveLength(1);
  });

  it.skipIf(typeof process.getuid !== "function")(
    "without FLAIO_HOOK_SOCKET, uses the default app socket only when its directory is private",
    async () => {
      const tmp = path.join(root, "tmp");
      const sockDir = path.join(tmp, `flaio-${process.getuid?.()}`);
      fs.mkdirSync(sockDir, { recursive: true, mode: 0o755 });
      fs.chmodSync(sockDir, 0o755);
      const dir = path.join(root, "sb");
      fs.mkdirSync(dir);
      const app = fakeDaemon(path.join(sockDir, "hooks.sock"), (_m, s) =>
        s.end(JSON.stringify({ type: "permission_reply", payload: { allowed: true } }) + "\n"),
      );
      await app;
      const env = baseEnv({ FLAIO_SIDEBAND_DIR: dir, TMPDIR: tmp });
      const open = await run(process.execPath, [rpcPath, "permission"], START, env);
      expect(open).toMatchObject({ code: 0, stdout: "" });
      expect(app.received).toEqual([]);

      fs.chmodSync(sockDir, 0o700);
      const owned = await run(process.execPath, [rpcPath, "permission"], START, env);
      expect(JSON.parse(owned.stdout).hookSpecificOutput.decision).toEqual({ behavior: "allow" });
      expect(app.received).toHaveLength(1);
    },
  );

  it("await-reply exits 2 with the prefixed reply on stderr (wakes the session)", async () => {
    const daemon = fakeDaemon(sockPath, (_m, s) => s.end(JSON.stringify({ v: 1, type: "reply", text: "Blue." }) + "\n"));
    await daemon;
    const r = await run(process.execPath, [rpcPath, "await-reply"], START, baseEnv());
    expect(r.code).toBe(2);
    expect(r.stderr).toBe("[Flaio reply from the user] Blue.\n");
    expect(daemon.received[0]).toMatchObject({ type: "await_reply", sessionId: "s-1" });
  });

  it("await-reply exits 0 on cancel", async () => {
    const daemon = fakeDaemon(sockPath, (_m, s) => s.end(JSON.stringify({ v: 1, type: "cancel" }) + "\n"));
    await daemon;
    expect(await run(process.execPath, [rpcPath, "await-reply"], START, baseEnv())).toMatchObject({ code: 0, stderr: "" });
  });

  it("await-reply does nothing in a Flaio tab or a summary run", async () => {
    const daemon = fakeDaemon(sockPath, (_m, s) => s.end(JSON.stringify({ v: 1, type: "reply", text: "x" }) + "\n"));
    await daemon;
    const dir = path.join(root, "sb");
    fs.mkdirSync(dir);
    expect(await run(process.execPath, [rpcPath, "await-reply"], START, baseEnv({ FLAIO_SIDEBAND_DIR: dir }))).toMatchObject({ code: 0 });
    expect(await run(process.execPath, [rpcPath, "await-reply"], START, baseEnv({ FLAIO_SUMMARY_RUN: "1" }))).toMatchObject({ code: 0 });
    expect(daemon.received).toEqual([]);
  });

  it("forward sends one line as is (relay-hook.sh fallback without nc)", async () => {
    const daemon = fakeDaemon(sockPath);
    await daemon;
    const line = JSON.stringify({ v: 1, type: "event", hook: "Stop", claudePid: 1, entrypoint: "", flaioParentSessionId: "", payload: { session_id: "s" } });
    await run(process.execPath, [rpcPath, "forward"], line + "\n", baseEnv());
    await waitFor(() => daemon.received.length === 1);
    expect(daemon.received[0]).toMatchObject({ type: "event", hook: "Stop" });
  });
});
