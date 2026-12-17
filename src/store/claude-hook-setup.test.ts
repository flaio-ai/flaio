import { afterEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as string[]);
const globalSetup = vi.hoisted(() => ({
  claudePaths: vi.fn(() => ({ settingsPath: "/tmp/home/.claude/settings.json" })),
  readSettingsFile: vi.fn(),
  hasGlobalSetup: vi.fn(),
}));
const hookScripts = vi.hoisted(() => ({
  installHookScripts: vi.fn(),
  getClaudeHooksConfig: vi.fn((hookPath: string) => ({ hooks: hookPath })),
  getClaudeStatusLineConfig: vi.fn((statusLinePath: string) => ({ statusLine: statusLinePath })),
  mergeSettingsFile: vi.fn(),
}));
const install = vi.hoisted(() => ({
  removeLegacyHooks: vi.fn((p: string) => {
    calls.push(`removeLegacyHooks ${p}`);
    return Promise.resolve({ removed: [], backup: null });
  }),
}));
const notices = vi.hoisted(() => ({ showNotice: vi.fn() }));

vi.mock("../daemon/global-setup.js", () => globalSetup);
vi.mock("../agents/sideband/hook-scripts.js", () => hookScripts);
vi.mock("../hooks/install.js", () => install);
vi.mock("./notice-store.js", () => notices);

import { installClaudeHooks, isGlobalSetupInstalled } from "./claude-hook-setup.js";

afterEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
});

describe("isGlobalSetupInstalled", () => {
  it("reads the user's Claude settings", async () => {
    globalSetup.readSettingsFile.mockResolvedValue({ hooks: {} });
    globalSetup.hasGlobalSetup.mockReturnValue(true);
    await expect(isGlobalSetupInstalled()).resolves.toBe(true);
    expect(globalSetup.readSettingsFile).toHaveBeenCalledWith("/tmp/home/.claude/settings.json");
  });

  it("is false when the settings cannot be read or the paths cannot be found", async () => {
    globalSetup.readSettingsFile.mockRejectedValue(new Error("not JSON"));
    await expect(isGlobalSetupInstalled()).resolves.toBe(false);
    globalSetup.claudePaths.mockImplementationOnce(() => {
      throw new Error("no HOME");
    });
    await expect(isGlobalSetupInstalled()).resolves.toBe(false);
  });
});

const scripts = { hookPath: "/h/hook.sh", statusLinePath: "/h/status.sh", rpcPath: "/h/rpc.mjs" };

describe("installClaudeHooks", () => {
  it("removes the legacy hooks, then merges the sideband hooks with the helper (absolute node path) without global setup", async () => {
    globalSetup.readSettingsFile.mockResolvedValue({});
    globalSetup.hasGlobalSetup.mockReturnValue(false);
    hookScripts.installHookScripts.mockResolvedValue(scripts);
    hookScripts.mergeSettingsFile.mockResolvedValue(undefined);
    await installClaudeHooks();
    expect(calls[0]).toMatch(/^removeLegacyHooks .*\.claude\/settings\.json$/);
    expect(hookScripts.getClaudeHooksConfig).toHaveBeenCalledWith("/h/hook.sh", { rpcPath: "/h/rpc.mjs", nodePath: process.execPath });
    expect(hookScripts.mergeSettingsFile).toHaveBeenCalledWith(expect.stringMatching(/\.claude\/settings\.json$/), { hooks: "/h/hook.sh", statusLine: "/h/status.sh" });
  });

  it("with global setup removes the legacy hooks and only refreshes the scripts, never failing on script errors", async () => {
    globalSetup.readSettingsFile.mockResolvedValue({});
    globalSetup.hasGlobalSetup.mockReturnValue(true);
    hookScripts.installHookScripts.mockRejectedValue(new Error("read-only"));
    await expect(installClaudeHooks()).resolves.toBeUndefined();
    expect(calls.every((c) => c.startsWith("removeLegacyHooks"))).toBe(true);
    expect(calls.length).toBeGreaterThan(0);
    expect(hookScripts.mergeSettingsFile).not.toHaveBeenCalled();
  });

  it("keeps going and shows why when the settings can't be changed (unparseable file)", async () => {
    globalSetup.readSettingsFile.mockResolvedValue({});
    globalSetup.hasGlobalSetup.mockReturnValue(false);
    install.removeLegacyHooks.mockRejectedValueOnce(new Error("Flaio did not change settings.json"));
    hookScripts.installHookScripts.mockResolvedValue(scripts);
    hookScripts.mergeSettingsFile.mockRejectedValue(new Error("Flaio did not change settings.json: not JSON"));
    await expect(installClaudeHooks()).resolves.toBeUndefined();
    expect(notices.showNotice).toHaveBeenCalledWith("Flaio did not change settings.json: not JSON", expect.any(Number));
  });
});
