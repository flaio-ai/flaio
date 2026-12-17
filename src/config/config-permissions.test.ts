// ~/.config/flaio holds tokens: created 0700, and an existing 0755 one (older
// releases) is tightened on start. HOME is a temp dir for the whole file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-config-perms-"));
const realHome = process.env.HOME;
const configDir = path.join(home, ".config", "flaio");
const modeOf = (p: string): number => fs.statSync(p).mode & 0o777;

beforeEach(() => {
  process.env.HOME = home;
  vi.resetModules();
  fs.rmSync(path.join(home, ".config"), { recursive: true, force: true });
});
afterAll(() => {
  process.env.HOME = realHome;
  fs.rmSync(home, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("config dir permissions", () => {
  it("loadConfig tightens an existing 0755 config dir to 0700", async () => {
    fs.mkdirSync(configDir, { recursive: true, mode: 0o755 });
    fs.chmodSync(configDir, 0o755);
    const { loadConfig } = await import("./config.js");
    loadConfig();
    expect(modeOf(configDir)).toBe(0o700);
  });

  it("saveConfig creates the dir 0700 and the file 0600", async () => {
    const { loadConfig, saveConfig } = await import("./config.js");
    saveConfig(loadConfig());
    expect(modeOf(configDir)).toBe(0o700);
    expect(modeOf(path.join(configDir, "settings.json"))).toBe(0o600);
  });
});
