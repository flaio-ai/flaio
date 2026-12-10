import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let home: string;
let originalHome: string | undefined;

beforeEach(() => {
  originalHome = process.env.HOME;
  home = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-memory-config-"));
  process.env.HOME = home;
  vi.resetModules();
});

afterEach(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  fs.rmSync(home, { recursive: true, force: true });
  vi.resetModules();
});

describe("config memory.enabled", () => {
  it("is on by default", async () => {
    const { loadConfig } = await import("../config/config.js");
    expect(loadConfig().memory).toEqual({ enabled: true });
  });

  it("can be switched off in the settings file", async () => {
    const dir = path.join(home, ".config", "flaio");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ memory: { enabled: false } }));
    const { loadConfig, getConfigPath } = await import("../config/config.js");
    expect(getConfigPath().startsWith(home)).toBe(true);
    expect(loadConfig().memory).toEqual({ enabled: false });
  });
});
