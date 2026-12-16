// Legacy per-app hooks installer. HOME points at a temp dir for the whole file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "fi-home-"));
const realHome = process.env.HOME;
const settingsPath = path.join(home, ".claude", "settings.json");

beforeAll(() => {
  process.env.HOME = home;
  vi.resetModules();
});
afterAll(() => {
  process.env.HOME = realHome;
  fs.rmSync(home, { recursive: true, force: true });
});

type Settings = { hooks: Record<string, { hooks: { command: string; timeout: number }[] }[]> };

describe("installHooks", () => {
  it("installs into empty settings (fresh machine) and writes hook timeouts in seconds (600 / 10), and repairs millisecond values from older releases", async () => {
    const { installHooks } = await import("./install.js");
    installHooks({ silent: true });
    let s = JSON.parse(fs.readFileSync(settingsPath, "utf-8")) as Settings;
    expect(s.hooks.PermissionRequest?.[0]?.hooks[0]?.timeout).toBe(600);
    expect(s.hooks.PostToolUse?.[0]?.hooks[0]?.timeout).toBe(10);
    expect(s.hooks.Notification?.[0]?.hooks[0]?.timeout).toBe(10);

    const p = s.hooks.PermissionRequest?.[0]?.hooks[0];
    if (p) p.timeout = 310000;
    fs.writeFileSync(settingsPath, JSON.stringify(s));
    installHooks({ silent: true });
    s = JSON.parse(fs.readFileSync(settingsPath, "utf-8")) as Settings;
    expect(s.hooks.PermissionRequest).toHaveLength(1);
    expect(s.hooks.PermissionRequest?.[0]?.hooks[0]?.timeout).toBe(600);
  });
});
