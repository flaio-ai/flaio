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
const install = vi.hoisted(() => ({ installHooks: vi.fn(() => calls.push("installHooks")) }));

vi.mock("../daemon/global-setup.js", () => globalSetup);
vi.mock("../agents/sideband/hook-scripts.js", () => hookScripts);
vi.mock("../hooks/install.js", () => install);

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

describe("installClaudeHooks", () => {
  it("installs the per-app hooks and merges sideband hooks without global setup", async () => {
    globalSetup.readSettingsFile.mockResolvedValue({});
    globalSetup.hasGlobalSetup.mockReturnValue(false);
    hookScripts.installHookScripts.mockResolvedValue({ hookPath: "/h/hook.sh", statusLinePath: "/h/status.sh" });
    hookScripts.mergeSettingsFile.mockResolvedValue(undefined);
    await installClaudeHooks();
    expect(calls).toEqual(["installHooks"]);
    expect(hookScripts.mergeSettingsFile).toHaveBeenCalledWith(expect.stringMatching(/\.claude\/settings\.json$/), { hooks: "/h/hook.sh", statusLine: "/h/status.sh" });
  });

  it("only refreshes the scripts with global setup, and never fails on script errors", async () => {
    globalSetup.readSettingsFile.mockResolvedValue({});
    globalSetup.hasGlobalSetup.mockReturnValue(true);
    hookScripts.installHookScripts.mockRejectedValue(new Error("read-only"));
    await expect(installClaudeHooks()).resolves.toBeUndefined();
    expect(calls).toEqual([]);
    expect(hookScripts.mergeSettingsFile).not.toHaveBeenCalled();
  });

  it("keeps going when merging the sideband settings fails", async () => {
    globalSetup.readSettingsFile.mockResolvedValue({});
    globalSetup.hasGlobalSetup.mockReturnValue(false);
    hookScripts.installHookScripts.mockResolvedValue({ hookPath: "/h/hook.sh", statusLinePath: "/h/status.sh" });
    hookScripts.mergeSettingsFile.mockRejectedValue(new Error("EACCES"));
    await expect(installClaudeHooks()).resolves.toBeUndefined();
    expect(calls).toEqual(["installHooks"]);
  });
});
