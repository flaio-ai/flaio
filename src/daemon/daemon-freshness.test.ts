import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandResult, RunCommand } from "./global-setup.js";
import { describeFreshness, ensureDaemonCurrent, type FreshnessDeps } from "./daemon-freshness.js";
import { acquireRestartLock } from "./daemon-restart-lock.js";
import { launchdPlist, serviceFilePath, systemdUnit, type ServicePlatform } from "./service.js";
import { DaemonSocketServer } from "./socket-server.js";

const SCRIPT = "/usr/local/lib/node_modules/flaio-cli/dist/cli.js";
const flaio = { command: "/usr/local/bin/node", args: [SCRIPT] };
const dirs: string[] = [];
const servers: DaemonSocketServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
  dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
});

const tempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-"));
  dirs.push(dir);
  return dir;
};

const okResult: CommandResult = { code: 0, stdout: "", stderr: "" };

function fakeRun(result: CommandResult | Error = okResult): { run: RunCommand; calls: string[][] } {
  const calls: string[][] = [];
  const run: RunCommand = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (result instanceof Error) throw result;
    return result;
  };
  return { run, calls };
}

async function startDaemon(socketPath: string, version?: string): Promise<void> {
  const server = new DaemonSocketServer({ socketPath, onRequest: () => {}, ...(version ? { version } : {}) });
  await server.start();
  servers.push(server);
}

interface Setup {
  home: string;
  socketPath: string;
  calls: string[][];
  deps: (over?: Partial<FreshnessDeps>) => FreshnessDeps;
}

function setup(platform: ServicePlatform = "launchd", opts: { installed?: boolean; run?: CommandResult | Error } = {}): Setup {
  const home = tempDir();
  const socketPath = path.join(home, "run", "d.sock");
  const file = serviceFilePath(platform, home);
  if (opts.installed !== false && file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, platform === "launchd" ? launchdPlist({ home, flaio, pathEnv: "/usr/bin" }) : systemdUnit({ flaio, pathEnv: "/usr/bin" }));
  }
  const { run, calls } = fakeRun(opts.run);
  const deps = (over: Partial<FreshnessDeps> = {}): FreshnessDeps => ({
    home,
    uid: 501,
    platform,
    run,
    ownVersion: "1.8.1",
    socketPath,
    entryScript: SCRIPT,
    readServiceFile: (f) => fs.promises.readFile(f, "utf-8").catch(() => null),
    now: () => Date.now(),
    acquireLock: acquireRestartLock,
    queryTimeoutMs: 300,
    ...over,
  });
  return { home, socketPath, calls, deps };
}

describe("ensureDaemonCurrent", () => {
  it("does nothing without a service file", async () => {
    const s = setup("launchd", { installed: false });
    await startDaemon(s.socketPath, "1.7.4");
    expect(await ensureDaemonCurrent(s.deps())).toEqual({ action: "none", to: "1.8.1", reason: "not-installed" });
    expect(s.calls).toEqual([]);
  });

  it("does nothing on a platform without a service manager", async () => {
    const s = setup("unsupported");
    const result = await ensureDaemonCurrent(s.deps());
    expect(result.action).toBe("none");
    expect(s.calls).toEqual([]);
  });

  it("does not start a daemon that is not running", async () => {
    const s = setup();
    expect(await ensureDaemonCurrent(s.deps())).toEqual({ action: "none", to: "1.8.1", reason: "not-running" });
    expect(s.calls).toEqual([]);
  });

  it("leaves a daemon on the same version alone", async () => {
    const s = setup();
    await startDaemon(s.socketPath, "1.8.1");
    expect(await ensureDaemonCurrent(s.deps())).toEqual({ action: "none", from: "1.8.1", to: "1.8.1", reason: "current" });
    expect(s.calls).toEqual([]);
  });

  it("kicks the launchd agent when the daemon runs another version", async () => {
    const s = setup();
    await startDaemon(s.socketPath, "1.7.4");
    expect(await ensureDaemonCurrent(s.deps())).toEqual({ action: "restarted", from: "1.7.4", to: "1.8.1" });
    expect(s.calls).toEqual([["launchctl", "kickstart", "-k", "gui/501/ai.flaio.daemon"]]);
  });

  it("restarts the systemd user unit when the daemon runs another version", async () => {
    const s = setup("systemd");
    await startDaemon(s.socketPath, "1.7.4");
    expect(await ensureDaemonCurrent(s.deps())).toEqual({ action: "restarted", from: "1.7.4", to: "1.8.1" });
    expect(s.calls).toEqual([["systemctl", "--user", "restart", "flaio-daemon.service"]]);
  });

  it("restarts a daemon that predates the version request", async () => {
    const s = setup();
    await startDaemon(s.socketPath);
    expect(await ensureDaemonCurrent(s.deps())).toEqual({ action: "restarted", from: undefined, to: "1.8.1" });
    expect(s.calls).toHaveLength(1);
  });

  it("skips while another process holds a fresh restart lock", async () => {
    const s = setup();
    await startDaemon(s.socketPath, "1.7.4");
    const results = await Promise.all([ensureDaemonCurrent(s.deps()), ensureDaemonCurrent(s.deps()), ensureDaemonCurrent(s.deps())]);
    expect(results.filter((r) => r.action === "restarted")).toHaveLength(1);
    expect(results.filter((r) => r.action === "skipped-locked")).toHaveLength(2);
    expect(s.calls).toHaveLength(1);
  });

  it("restarts when the lock is stale", async () => {
    const s = setup();
    await startDaemon(s.socketPath, "1.7.4");
    await ensureDaemonCurrent(s.deps());
    const later = Date.now() + 120_000;
    expect((await ensureDaemonCurrent(s.deps({ now: () => later }))).action).toBe("restarted");
    expect(s.calls).toHaveLength(2);
  });

  it("does nothing when this process is not the install the service runs", async () => {
    const s = setup();
    await startDaemon(s.socketPath, "1.7.4");
    const other = await ensureDaemonCurrent(s.deps({ entryScript: "/home/dev/flaio/dist/cli.js" }));
    expect(other).toEqual({ action: "none", to: "1.8.1", reason: "other-installation" });
    expect((await ensureDaemonCurrent(s.deps({ entryScript: null }))).action).toBe("none");
    expect(s.calls).toEqual([]);
  });

  it("returns failed when the restart command fails", async () => {
    const s = setup("launchd", { run: { code: 113, stdout: "", stderr: "Could not find service" } });
    await startDaemon(s.socketPath, "1.7.4");
    expect(await ensureDaemonCurrent(s.deps())).toEqual({ action: "failed", from: "1.7.4", to: "1.8.1", reason: "Could not find service" });
  });

  it("returns failed instead of throwing when the runner throws", async () => {
    const s = setup("launchd", { run: new Error("spawn EACCES") });
    await startDaemon(s.socketPath, "1.7.4");
    expect(await ensureDaemonCurrent(s.deps())).toMatchObject({ action: "failed", reason: "spawn EACCES" });
  });

  it("stays within its budget when the daemon accepts and never answers", async () => {
    const s = setup();
    fs.mkdirSync(path.dirname(s.socketPath), { recursive: true });
    const silent = net.createServer((c) => c.resume());
    await new Promise<void>((resolve) => silent.listen(s.socketPath, resolve));
    const started = Date.now();
    const result = await ensureDaemonCurrent(s.deps({ queryTimeoutMs: 5000, budgetMs: 150 }));
    const elapsed = Date.now() - started;
    await new Promise<void>((resolve) => silent.close(() => resolve()));
    expect(result).toMatchObject({ action: "failed", reason: "timed out" });
    expect(elapsed).toBeLessThan(1000);
  });

  it("leaves a daemon that does not answer in time alone", async () => {
    const s = setup();
    fs.mkdirSync(path.dirname(s.socketPath), { recursive: true });
    const silent = net.createServer((c) => c.resume());
    await new Promise<void>((resolve) => silent.listen(s.socketPath, resolve));
    const result = await ensureDaemonCurrent(s.deps({ queryTimeoutMs: 100, budgetMs: 2000 }));
    await new Promise<void>((resolve) => silent.close(() => resolve()));
    expect(result).toMatchObject({ action: "none", reason: "busy" });
    expect(s.calls).toEqual([]);
  });
});

describe("describeFreshness", () => {
  it("words each outcome for `flaio status`", () => {
    expect(describeFreshness({ action: "none", from: "1.8.1", to: "1.8.1", reason: "current" })).toBe("Daemon: v1.8.1 (current)");
    expect(describeFreshness({ action: "restarted", from: "1.7.4", to: "1.8.1" })).toBe("Daemon: restarted (v1.7.4 → v1.8.1)");
    expect(describeFreshness({ action: "restarted", to: "1.8.1" })).toBe("Daemon: restarted (older version → v1.8.1)");
    expect(describeFreshness({ action: "none", to: "1.8.1", reason: "not-running" })).toBe("Daemon: not running");
    expect(describeFreshness({ action: "none", to: "1.8.1", reason: "busy" })).toBe("Daemon: not answering");
    expect(describeFreshness({ action: "none", to: "1.8.1", reason: "not-installed" })).toBe("Daemon: not installed");
    expect(describeFreshness({ action: "failed", to: "1.8.1", reason: "boom" })).toBe("Daemon: restart failed (boom)");
    expect(describeFreshness({ action: "skipped-locked", to: "1.8.1" })).toBe("Daemon: restart in progress");
  });
});
