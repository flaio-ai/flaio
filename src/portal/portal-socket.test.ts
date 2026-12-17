// The portal socket lives in the per-user owner-only run dir, never the shared
// /tmp/flaio, and clients refuse a dir others can enter. HOME is a temp dir.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Short path: unix socket paths are limited to ~104 bytes.
const home = fs.mkdtempSync(path.join("/tmp", "fp-"));
const realHome = process.env.HOME;
const runDir = path.join(home, ".config", "flaio", "run");
const modeOf = (p: string): number => fs.statSync(p).mode & 0o777;

beforeAll(() => {
  process.env.HOME = home;
  vi.resetModules();
});
afterAll(() => {
  process.env.HOME = realHome;
  fs.rmSync(home, { recursive: true, force: true });
});

describe.skipIf(typeof process.getuid !== "function")("portal socket", () => {
  it("listens in ~/.config/flaio/run (0700, socket owner-only) and clients refuse it once others can enter the dir", async () => {
    const { portalSocketPath } = await import("./portal-socket.js");
    const { PortalServer } = await import("./portal-server.js");
    const { listSessions } = await import("./portal-client.js");
    expect(portalSocketPath()).toBe(path.join(runDir, "portal.sock"));
    expect(portalSocketPath().startsWith(path.join(os.tmpdir(), "flaio") + path.sep)).toBe(false);

    const server = new PortalServer();
    await server.start();
    try {
      expect(modeOf(runDir)).toBe(0o700);
      expect(modeOf(portalSocketPath()) & 0o077).toBe(0);
      await expect(listSessions()).resolves.toEqual([]);

      fs.chmodSync(runDir, 0o755);
      await expect(listSessions()).resolves.toBeNull();
    } finally {
      fs.chmodSync(runDir, 0o700);
      await server.stop();
    }
  });

  it("refuses to start in a run dir that is a symlink", async () => {
    const { PortalServer } = await import("./portal-server.js");
    fs.rmSync(runDir, { recursive: true, force: true });
    const elsewhere = path.join(home, "elsewhere");
    fs.mkdirSync(elsewhere, { mode: 0o777 });
    fs.symlinkSync(elsewhere, runDir);
    await expect(new PortalServer().start()).rejects.toThrow(/not a directory owned by the current user/);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
    fs.unlinkSync(runDir);
  });
});
