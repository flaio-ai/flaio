import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listenOnSocket, prepareSocketDir, releaseSocketServer, startHealTimer } from "./hook-socket-lifecycle.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "fhl-"));
  dirs.push(d);
  return d;
}

describe("prepareSocketDir", () => {
  it("creates a caller-supplied directory and keeps the path", () => {
    const p = path.join(tempDir(), "nested", "hooks.sock");
    expect(prepareSocketDir(p, false)).toBe(p);
    expect(fs.statSync(path.dirname(p)).isDirectory()).toBe(true);
  });
});

describe("startHealTimer", () => {
  it("is off for a zero interval", () => {
    expect(startHealTimer(0, async () => "ok")).toBeNull();
  });

  it("runs the check on the interval and survives a failing check", async () => {
    vi.useFakeTimers();
    try {
      const check = vi.fn(async () => {
        throw new Error("boom");
      });
      const timer = startHealTimer(1000, check);
      await vi.advanceTimersByTimeAsync(2500);
      expect(check).toHaveBeenCalledTimes(2);
      if (timer) clearInterval(timer);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("listenOnSocket / releaseSocketServer", () => {
  it("replaces a stale file, listens, and unlinks our socket on release", async () => {
    const p = path.join(tempDir(), "hooks.sock");
    fs.writeFileSync(p, "stale");
    const servers: net.Server[] = [];
    await listenOnSocket(p, (c) => c.end(), (s) => servers.push(s));
    expect(servers).toHaveLength(1);
    expect(fs.statSync(p).isSocket()).toBe(true);
    const [server] = servers;
    if (server) await releaseSocketServer(server, p, true);
    expect(fs.existsSync(p)).toBe(false);
  });

  it("rejects when the directory does not exist", async () => {
    const p = path.join(tempDir(), "missing", "hooks.sock");
    await expect(listenOnSocket(p, () => {}, () => {})).rejects.toThrow();
  });
});
