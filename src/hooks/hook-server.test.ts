import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import net from "node:net";
import { HookServer, defaultHookSocketDir, ensurePrivateSocketDir, getHookSocketPath, isSocketLive, perProcessSocketPath } from "./hook-server.js";

const posix = process.platform !== "win32" && typeof process.getuid === "function";

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-hsdir-test-"));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe.skipIf(!posix)("ensurePrivateSocketDir", () => {
  it("creates the directory owner-only", () => {
    const dir = path.join(tmp, "flaio");
    ensurePrivateSocketDir(dir);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("tightens a pre-existing world-writable directory we own", () => {
    const dir = path.join(tmp, "flaio");
    fs.mkdirSync(dir);
    fs.chmodSync(dir, 0o777);
    ensurePrivateSocketDir(dir);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("refuses a symlink planted in place of the directory", () => {
    const target = path.join(tmp, "attacker");
    fs.mkdirSync(target, { mode: 0o777 });
    const dir = path.join(tmp, "flaio");
    fs.symlinkSync(target, dir);
    expect(() => ensurePrivateSocketDir(dir)).toThrow(/not a directory owned by the current user/);
  });

  it.skipIf(process.getuid?.() !== 0)("refuses a directory owned by another user", () => {
    const dir = path.join(tmp, "flaio");
    fs.mkdirSync(dir, { mode: 0o777 });
    fs.chownSync(dir, 12345, 12345);
    expect(() => ensurePrivateSocketDir(dir)).toThrow(/not a directory owned by the current user/);
  });
});

describe.skipIf(!posix)("hook socket path (per user)", () => {
  const saved = { TMPDIR: process.env.TMPDIR, HOME: process.env.HOME, FLAIO_HOOK_SOCKET: process.env.FLAIO_HOOK_SOCKET };
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  const tmpExtra: string[] = [];
  afterEach(() => {
    restore();
    for (const d of tmpExtra.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("defaults to a per-user dir and honours FLAIO_HOOK_SOCKET", () => {
    delete process.env.FLAIO_HOOK_SOCKET;
    process.env.TMPDIR = tmp;
    expect(defaultHookSocketDir()).toBe(path.join(tmp, `flaio-${process.getuid?.()}`));
    fs.mkdirSync(defaultHookSocketDir(), { recursive: true, mode: 0o700 });
    expect(getHookSocketPath()).toBe(path.join(defaultHookSocketDir(), "hooks.sock"));
    process.env.FLAIO_HOOK_SOCKET = "/x/y.sock";
    expect(getHookSocketPath()).toBe("/x/y.sock");
  });

  it("the app hook server listens on the default path and exports it for children", async () => {
    delete process.env.FLAIO_HOOK_SOCKET;
    process.env.TMPDIR = tmp;
    const server = new HookServer();
    await server.start();
    try {
      expect(server.socketPath).toBe(path.join(tmp, `flaio-${process.getuid?.()}`, "hooks.sock"));
      expect(process.env.FLAIO_HOOK_SOCKET).toBe(server.socketPath);
      expect(getHookSocketPath()).toBe(server.socketPath);
      expect(fs.statSync(path.dirname(server.socketPath)).mode & 0o777).toBe(0o700);
    } finally {
      await server.stop();
    }
  });

  it("falls back to the config dir when the default dir is not ours", async () => {
    delete process.env.FLAIO_HOOK_SOCKET;
    // Short base: unix socket paths are limited to ~104 bytes.
    const base = fs.mkdtempSync("/tmp/fhs-");
    tmpExtra.push(base);
    process.env.TMPDIR = path.join(base, "t");
    process.env.HOME = path.join(base, "h");
    fs.mkdirSync(process.env.TMPDIR);
    const attacker = path.join(base, "attacker");
    fs.mkdirSync(attacker, { mode: 0o777 });
    fs.symlinkSync(attacker, path.join(process.env.TMPDIR, `flaio-${process.getuid?.()}`));

    const server = new HookServer();
    await server.start();
    try {
      expect(server.socketPath).toBe(path.join(base, "h", ".config", "flaio", "run", "hooks.sock"));
      expect(process.env.FLAIO_HOOK_SOCKET).toBe(server.socketPath);
      expect(fs.readdirSync(attacker)).toEqual([]);
    } finally {
      await server.stop();
    }
  });

  it("an explicit socketPath does not touch the process env", async () => {
    delete process.env.FLAIO_HOOK_SOCKET;
    const server = new HookServer({ socketPath: path.join(tmp, "s.sock") });
    await server.start();
    try {
      expect(process.env.FLAIO_HOOK_SOCKET).toBeUndefined();
    } finally {
      await server.stop();
    }
  });
});

/** Send one "stop" hook message and resolve with the parsed reply (null on error or timeout). */
function ping(socketPath: string): Promise<unknown> {
  return new Promise((resolve) => {
    const conn = net.createConnection(socketPath, () => conn.write(JSON.stringify({ type: "stop", payload: {} }) + "\n"));
    let buf = "";
    const timer = setTimeout(() => { conn.destroy(); resolve(null); }, 2000);
    conn.on("data", (d) => {
      buf += d.toString();
      const i = buf.indexOf("\n");
      if (i >= 0) { clearTimeout(timer); conn.end(); resolve(JSON.parse(buf.slice(0, i))); }
    });
    conn.on("error", () => { clearTimeout(timer); resolve(null); });
  });
}

describe.skipIf(!posix)("two Flaio processes on one hook socket path", () => {
  const servers: HookServer[] = [];
  const saved = process.env.FLAIO_HOOK_SOCKET;
  afterEach(async () => {
    for (const s of servers.splice(0)) await s.stop();
    if (saved === undefined) delete process.env.FLAIO_HOOK_SOCKET;
    else process.env.FLAIO_HOOK_SOCKET = saved;
  });
  const start = async (socketPath: string, exportEnv = false) => {
    const s = new HookServer({ socketPath, exportEnv });
    servers.push(s);
    await s.start();
    return s;
  };

  it("perProcessSocketPath puts the pid before the extension, in the same dir", () => {
    expect(perProcessSocketPath("/run/flaio/hooks.sock", 42)).toBe("/run/flaio/hooks-42.sock");
    expect(perProcessSocketPath("/run/flaio/hooks", 42)).toBe("/run/flaio/hooks-42.sock");
  });

  it("isSocketLive: true for a listening server, false for a missing path or a plain file", async () => {
    const p = path.join(tmp, "hooks.sock");
    expect(await isSocketLive(p)).toBe(false);
    fs.writeFileSync(path.join(tmp, "plain"), "x");
    expect(await isSocketLive(path.join(tmp, "plain"))).toBe(false);
    await start(p);
    expect(await isSocketLive(p)).toBe(true);
  });

  it("a second server next to a live one takes a per-process path and leaves the first one serving", async () => {
    const p = path.join(tmp, "hooks.sock");
    const first = await start(p);
    const second = await start(p, true);
    expect(first.socketPath).toBe(p);
    expect(second.socketPath).toBe(perProcessSocketPath(p));
    // The second exports its own path, so its agents and hooks reach it.
    expect(process.env.FLAIO_HOOK_SOCKET).toBe(second.socketPath);
    expect(await ping(p)).toEqual({ type: "ack", payload: {} });
    expect(await ping(second.socketPath)).toEqual({ type: "ack", payload: {} });
  });

  it("stopping the second server does not remove the first one's socket", async () => {
    const p = path.join(tmp, "hooks.sock");
    await start(p);
    const second = await start(p);
    await second.stop();
    servers.splice(servers.indexOf(second), 1);
    expect(fs.existsSync(second.socketPath)).toBe(false);
    expect(fs.existsSync(p)).toBe(true);
    expect(await ping(p)).toEqual({ type: "ack", payload: {} });
  });

  it("replaces a stale socket file that nobody serves", async () => {
    const p = path.join(tmp, "hooks.sock");
    fs.writeFileSync(p, "");
    const s = await start(p);
    expect(s.socketPath).toBe(p);
    expect(await ping(p)).toEqual({ type: "ack", payload: {} });
  });

  it("on stop, leaves a file another process put at the path since", async () => {
    const p = path.join(tmp, "hooks.sock");
    const s = await start(p);
    fs.unlinkSync(p);
    fs.writeFileSync(p, "someone else's");
    await s.stop();
    servers.splice(servers.indexOf(s), 1);
    expect(fs.readFileSync(p, "utf8")).toBe("someone else's");
  });

  it("on stop, removes its own socket file", async () => {
    const p = path.join(tmp, "hooks.sock");
    const s = await start(p);
    await s.stop();
    servers.splice(servers.indexOf(s), 1);
    expect(fs.existsSync(p)).toBe(false);
  });
});

describe.skipIf(!posix)("hook socket self-healing", () => {
  const servers: HookServer[] = [];
  afterEach(async () => {
    for (const s of servers.splice(0)) await s.stop();
  });
  const start = async (socketPath: string, healIntervalMs = 0) => {
    const s = new HookServer({ socketPath, exportEnv: false, healIntervalMs });
    servers.push(s);
    await s.start();
    return s;
  };

  it("reports ok while its socket file is intact", async () => {
    const s = await start(path.join(tmp, "hooks.sock"));
    expect(await s.checkSocket()).toBe("ok");
  });

  it("rebinds the same path after its socket file is deleted", async () => {
    const p = path.join(tmp, "hooks.sock");
    const s = await start(p);
    fs.unlinkSync(p);
    expect(await ping(p)).toBeNull();
    expect(await s.checkSocket()).toBe("rebound");
    expect(s.socketPath).toBe(p);
    expect(await ping(p)).toEqual({ type: "ack", payload: {} });
  });

  it("heals on its own on the periodic check", async () => {
    const p = path.join(tmp, "hooks.sock");
    await start(p, 40);
    fs.unlinkSync(p);
    await new Promise((r) => setTimeout(r, 300));
    expect(await ping(p)).toEqual({ type: "ack", payload: {} });
  });

  it("moves to a per-process path, without unlinking it, when another process now serves the path", async () => {
    const p = path.join(tmp, "hooks.sock");
    const first = await start(p);
    fs.unlinkSync(p);
    const other = await start(p); // nobody answers at p any more, so it takes p
    expect(other.socketPath).toBe(p);
    expect(await first.checkSocket()).toBe("moved");
    expect(first.socketPath).toBe(perProcessSocketPath(p));
    expect(await ping(p)).toEqual({ type: "ack", payload: {} });
    expect(await ping(first.socketPath)).toEqual({ type: "ack", payload: {} });
    await first.stop();
    servers.splice(servers.indexOf(first), 1);
    expect(await ping(p)).toEqual({ type: "ack", payload: {} });
  });

  it("concurrent checks share one rebind", async () => {
    const p = path.join(tmp, "hooks.sock");
    const s = await start(p);
    fs.unlinkSync(p);
    const [a, b] = await Promise.all([s.checkSocket(), s.checkSocket()]);
    expect([a, b]).toEqual(["rebound", "rebound"]);
    expect(await ping(p)).toEqual({ type: "ack", payload: {} });
  });

  it("does nothing once stopped", async () => {
    const s = await start(path.join(tmp, "hooks.sock"));
    await s.stop();
    servers.splice(servers.indexOf(s), 1);
    expect(await s.checkSocket()).toBe("not_running");
  });
});
