// The crash-recovery heartbeat: per-user owner-only dir, 0600, never written
// through or read from a symlink. HOME is a temp dir.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-heartbeat-"));
const realHome = process.env.HOME;

beforeAll(() => {
  process.env.HOME = home;
  vi.resetModules();
});
afterAll(() => {
  process.env.HOME = realHome;
  fs.rmSync(home, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("heartbeat file", () => {
  it("lives under ~/.config/flaio/run (0700), is written 0600, and is read back", async () => {
    const hb = await import("./heartbeat-file.js");
    expect(hb.heartbeatPath()).toBe(path.join(home, ".config", "flaio", "run", "cli-heartbeat.json"));
    hb.writeHeartbeatFile('{"pid":1}');
    expect(fs.statSync(hb.heartbeatDir()).mode & 0o777).toBe(0o700);
    expect(fs.statSync(hb.heartbeatPath()).mode & 0o777).toBe(0o600);
    expect(hb.readHeartbeatFile()).toBe('{"pid":1}');
    hb.removeHeartbeatFile();
    expect(hb.readHeartbeatFile()).toBeNull();
  });

  it("neither writes through nor reads a symlink at its path", async () => {
    const hb = await import("./heartbeat-file.js");
    const target = path.join(home, "target.txt");
    fs.writeFileSync(target, "precious");
    fs.symlinkSync(target, hb.heartbeatPath());
    expect(() => hb.writeHeartbeatFile('{"pid":2}')).toThrow();
    expect(fs.readFileSync(target, "utf-8")).toBe("precious");
    expect(hb.readHeartbeatFile()).toBeNull();
  });
});
