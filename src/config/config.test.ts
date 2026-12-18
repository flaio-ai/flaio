import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseConfig } from "./config.js";
import { ORCHESTRATOR_EVENT_KINDS } from "../orchestrator/events.js";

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

/** A settings file as written before the orchestrator existed. */
const LEGACY_SETTINGS = {
  ui: { sidebarWidth: 30, narrowBreakpoint: 100, targetFps: 30, showCost: true },
  connectors: {
    slack: { enabled: true, botToken: "xoxb-test", channelId: "C1", pollInterval: 2000, timeout: 300000 },
    discord: { enabled: false, timeout: 300000 },
    telegram: { enabled: false, timeout: 300000 },
  },
  agents: { statusCheckInterval: 1000, detectorInterval: 5000, models: {} },
  relay: { enabled: true, authToken: "tok", autoConnect: true, defaultShareMode: "read-write", maxReplayBufferKB: 100, e2eEncryption: true },
  worktree: { planning: false, interactivePlanning: false, implementation: true },
  telemetry: { enabled: false, crashReports: true },
};

const ORCHESTRATOR_DEFAULTS = {
  enabled: false,
  driver: "claude",
  allowedDirs: [],
  wakeOn: ["session_waiting_input", "session_waiting_permission", "session_exited", "session_stuck", "phase_complete"],
  dailyWakeLimit: 50,
};

describe("orchestrator config", () => {
  it("is off by default, with defaults that parse for an empty config", () => {
    const config = parseConfig({});
    expect(config.orchestrator).toEqual(ORCHESTRATOR_DEFAULTS);
    expect(config.orchestrator.model).toBeUndefined();
  });

  it("wakes on every local event kind by default", () => {
    expect([...parseConfig({}).orchestrator.wakeOn].sort()).toEqual([...ORCHESTRATOR_EVENT_KINDS].sort());
  });

  it("a legacy settings file parses unchanged and gets the orchestrator defaults", () => {
    const config = parseConfig(LEGACY_SETTINGS);
    expect(config.orchestrator).toEqual(ORCHESTRATOR_DEFAULTS);
    expect(config.ui.sidebarWidth).toBe(30);
    expect(config.connectors.slack.botToken).toBe("xoxb-test");
    expect(config.relay.authToken).toBe("tok");
    expect(config.telemetry.enabled).toBe(false);
  });

  it("fills in the fields a partial orchestrator block leaves out", () => {
    const config = parseConfig({ ...LEGACY_SETTINGS, orchestrator: { enabled: true, allowedDirs: ["~/code"] } });
    expect(config.orchestrator).toEqual({ ...ORCHESTRATOR_DEFAULTS, enabled: true, allowedDirs: ["~/code"] });
  });

  it("keeps a full orchestrator block, including kinds this version does not know", () => {
    const orchestrator = {
      enabled: true,
      driver: "codex",
      model: "gpt-5",
      allowedDirs: ["/work/a", "/work/b"],
      wakeOn: ["session_exited", "ci_failed"],
      dailyWakeLimit: 5,
    };
    expect(parseConfig({ orchestrator }).orchestrator).toEqual(orchestrator);
  });

  it("rejects a negative or fractional wake limit", () => {
    expect(() => parseConfig({ orchestrator: { dailyWakeLimit: -1 } })).toThrow();
    expect(() => parseConfig({ orchestrator: { dailyWakeLimit: 1.5 } })).toThrow();
    expect(parseConfig({ orchestrator: { dailyWakeLimit: 0 } }).orchestrator.dailyWakeLimit).toBe(0);
  });

  it("does not share default arrays between parses", () => {
    const a = parseConfig({});
    a.orchestrator.allowedDirs.push("/x");
    a.orchestrator.wakeOn.length = 0;
    expect(parseConfig({}).orchestrator).toEqual(ORCHESTRATOR_DEFAULTS);
  });
});

describe("loadConfig with a legacy settings file on disk", () => {
  const realHome = process.env.HOME;
  let home: string | null = null;

  afterEach(() => {
    process.env.HOME = realHome;
    if (home) fs.rmSync(home, { recursive: true, force: true });
    home = null;
    vi.resetModules();
  });

  it("loads it, keeps its values and leaves the file as it was", async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-config-home-"));
    const file = path.join(home, ".config", "flaio", "settings.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const text = JSON.stringify(LEGACY_SETTINGS, null, 2) + "\n";
    fs.writeFileSync(file, text);

    process.env.HOME = home;
    vi.resetModules();
    const fresh = await import("./config.js");
    expect(fresh.getConfigPath()).toBe(file);
    const config = fresh.loadConfig();
    expect(config.orchestrator).toEqual(ORCHESTRATOR_DEFAULTS);
    expect(config.connectors.slack.channelId).toBe("C1");
    expect(config.ui.showCost).toBe(true);
    expect(fs.readFileSync(file, "utf-8")).toBe(text);
    // Loading creates no orchestrator files or playbook.
    expect(fs.readdirSync(path.dirname(file))).toEqual(["settings.json"]);
  });
});

describe("slack allowedUserIds", () => {
  it("defaults to an empty list (fail closed) for existing settings files", () => {
    const config = parseConfig({ connectors: { slack: { enabled: true, botToken: "xoxb-test", channelId: "C1" } } });
    expect(config.connectors.slack.allowedUserIds).toEqual([]);
  });

  it("keeps a configured array, normalised", () => {
    const config = parseConfig({ connectors: { slack: { allowedUserIds: ["u123", "U123", " W456 "] } } });
    expect(config.connectors.slack.allowedUserIds).toEqual(["U123", "W456"]);
  });

  it("accepts the comma separated string `flaio settings set` writes", () => {
    const config = parseConfig({ connectors: { slack: { allowedUserIds: "U1, U2" } } });
    expect(config.connectors.slack.allowedUserIds).toEqual(["U1", "U2"]);
  });

  it("treats an unusable value as no allowlist", () => {
    const config = parseConfig({ connectors: { slack: { allowedUserIds: 42 } } });
    expect(config.connectors.slack.allowedUserIds).toEqual([]);
  });
});

describe("workspace", () => {
  it("defaults to personal (no id) for existing settings files", () => {
    expect(parseConfig({ relay: { enabled: true } }).workspace).toEqual({});
  });

  it("keeps a stored org workspace with the account that chose it", () => {
    const config = parseConfig({ workspace: { id: "org_1", name: "Acme", uid: "user_1" } });
    expect(config.workspace).toEqual({ id: "org_1", name: "Acme", uid: "user_1" });
  });

  it.each([
    ["a personal id", { id: "u_user_1", uid: "user_1" }],
    ["an id without its account", { id: "org_1", name: "Acme" }],
    ["a path-unsafe id", { id: "org/1", uid: "user_1" }],
    ["a non-string id", { id: 42, uid: "user_1" }],
    ["a non-object", "org_1"],
  ])("drops %s (personal) without failing the whole file", (_label, workspace) => {
    const config = parseConfig({ ui: { showCost: true }, workspace });
    expect(config.workspace).toEqual({});
    expect(config.ui.showCost).toBe(true);
  });

  it("persists the choice to settings.json and loads it back", async () => {
    const fresh = await loadWith({ relay: { authToken: "tok", refreshToken: "ref" } });
    const { settingsStore } = await import("../store/settings-store.js");
    settingsStore.getState().load();
    settingsStore.getState().setWorkspace({ id: "org_9", name: "Nine", uid: "user_1" });

    const onDisk = JSON.parse(fs.readFileSync(fresh.getConfigPath(), "utf-8")) as Record<string, unknown>;
    expect(onDisk.workspace).toEqual({ id: "org_9", name: "Nine", uid: "user_1" });
    // Switching workspace never touches the sign-in tokens.
    expect(onDisk.relay).toMatchObject({ authToken: "tok", refreshToken: "ref" });
    expect(fresh.loadConfig().workspace).toEqual({ id: "org_9", name: "Nine", uid: "user_1" });

    settingsStore.getState().setWorkspace({});
    expect(fresh.loadConfig().workspace).toEqual({});
    expect(settingsStore.getState().config.workspace).toEqual({});
  });
});

describe("relay.machineName", () => {
  it("defaults to an empty name so `flaio settings set relay.machineName` can set it", () => {
    expect(parseConfig({}).relay.machineName).toBe("");
  });

  it("keeps a configured name", () => {
    expect(parseConfig({ relay: { machineName: "Studio Mac" } }).relay.machineName).toBe("Studio Mac");
  });
});

describe("relay.machineName from settings set", () => {
  it.each([
    ["a number", 2019, "2019"],
    ["a boolean", true, "true"],
    ["null", null, ""],
  ])("keeps the sign-in when machineName is %s", async (_label, machineName, expected) => {
    const { loadConfig } = await loadWith({ relay: { machineName, authToken: "t" } });
    const { relay } = loadConfig();
    expect(relay.authToken).toBe("t");
    expect(relay.machineName).toBe(expected);
  });
});
