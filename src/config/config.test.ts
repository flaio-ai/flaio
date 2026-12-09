import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// config.ts resolves its paths from os.homedir() at import time, so each test
// points HOME at a temp dir and imports a fresh copy of the module.
let home: string;

async function loadWith(raw: unknown) {
  const dir = path.join(home, ".config", "flaio");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify(raw));
  vi.resetModules();
  return import("./config.js");
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-config-test-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("loadConfig with legacy connector keys", () => {
  const legacy = {
    ui: { sidebarWidth: 31, showCost: true },
    connectors: {
      slack: { enabled: true, botToken: "xoxb-test", channelId: "C123", timeout: 1234 },
      discord: { enabled: true, botToken: "discord-token", channelId: "42", timeout: 300000 },
      telegram: { enabled: true, botToken: "tg-token", chatId: 99, timeout: 300000 },
    },
    relay: { enabled: true, autoConnect: false },
    agents: { maxConcurrentJobs: 5 },
  };

  it("loads without error and keeps the rest of the settings", async () => {
    const { loadConfig } = await loadWith(legacy);
    const config = loadConfig();

    expect(config.ui.sidebarWidth).toBe(31);
    expect(config.ui.showCost).toBe(true);
    expect(config.connectors.slack).toMatchObject({
      enabled: true,
      botToken: "xoxb-test",
      channelId: "C123",
      timeout: 1234,
    });
    expect(config.relay.enabled).toBe(true);
    expect(config.relay.autoConnect).toBe(false);
    expect(config.agents.maxConcurrentJobs).toBe(5);
  });

  it("ignores the removed discord/telegram blocks, even malformed ones", async () => {
    const { loadConfig } = await loadWith({
      ...legacy,
      connectors: { ...legacy.connectors, discord: "garbage", telegram: { timeout: "soon" } },
    });
    const config = loadConfig();

    expect(Object.keys(config.connectors)).toEqual(["slack"]);
    expect(config.connectors.slack.botToken).toBe("xoxb-test");
    expect(config.ui.sidebarWidth).toBe(31);
  });

  it("drops the legacy keys on save and leaves everything else intact", async () => {
    const { loadConfig, saveConfig, getConfigPath } = await loadWith(legacy);
    saveConfig(loadConfig());

    const saved = JSON.parse(fs.readFileSync(getConfigPath(), "utf-8"));
    expect(saved.connectors.discord).toBeUndefined();
    expect(saved.connectors.telegram).toBeUndefined();
    expect(saved.connectors.slack.botToken).toBe("xoxb-test");
    expect(saved.ui.sidebarWidth).toBe(31);
    expect(saved.relay.autoConnect).toBe(false);
  });
});
