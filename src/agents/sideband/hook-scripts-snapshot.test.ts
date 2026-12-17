// Pins the exact text of everything `flaio setup` and the hook installers
// generate: the hook scripts written to disk and the settings JSON (key order
// included, since that is what lands in the user's file). Any difference here
// is a behaviour change for every Claude Code session on the machine.
// Fixtures were captured from the code before the round-3 cleanup.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  getClaudeHooksConfig,
  getClaudeStatusLineConfig,
  getCopilotHooksConfig,
  getGeminiHooksConfig,
  installHookScripts,
} from "./hook-scripts.js";
import { desiredHooks, planGlobalSetup, planGlobalUninstall, type ClaudeSettings } from "../../daemon/global-setup.js";

const FIXTURES = path.join(__dirname, "__fixtures__");
const fixture = (name: string): string => path.join(FIXTURES, name);
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

const scripts = { hookPath: "/h/.config/flaio/hooks/relay-hook.sh", rpcPath: "/h/.config/flaio/hooks/relay-hook-rpc.mjs", nodePath: "/usr/local/bin/node" };
const spacedScripts = { hookPath: "/Users/a b/relay-hook.sh", rpcPath: "/Users/a $b/relay-hook-rpc.mjs", nodePath: "/opt/my node/node" };

/** Settings mixing every shape the planner has to handle. */
function mixedSettings(): ClaudeSettings {
  return {
    model: "opus",
    hooks: {
      Notification: [
        { matcher: "", hooks: [{ type: "command", command: "npx tsx /Users/u/code-relay/src/hooks/notification-hook.ts", timeout: 15000 }] },
        { matcher: "", hooks: [{ type: "command", command: "osascript -e 'display notification'" }] },
      ],
      PreToolUse: [
        { type: "command", command: "/Users/u/.config/flaio/hooks/relay-hook.sh" },
        { type: "command", command: "/Users/u/bin/flat-user-hook.sh" },
        "not-an-entry",
        { matcher: "Bash", note: "no hooks array" },
        {
          matcher: "Bash",
          hooks: [
            { type: "command", command: "/Users/u/.config/flaio/hooks/relay-hook.sh PreToolUse" },
            { type: "command", command: "/Users/u/bin/my-guard.sh" },
          ],
        },
        { matcher: "", hooks: [{ type: "command", command: "/Users/u/.config/flaio/hooks/relay-hook.sh PreToolUse" }] },
        { matcher: "", hooks: [{ type: "command", command: "/Users/u/.config/flaio/hooks/relay-hook.sh PreToolUse" }] },
      ],
      CustomEvent: "not-an-array",
      Stop: [{ hooks: [{ type: "command", command: "/Users/u/.config/code-relay/hooks/relay-hook.sh" }] }],
    },
    statusLine: { type: "command", command: "/x/relay-statusline.sh" },
  };
}

describe("generated hook scripts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-hook-scripts-"));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("writes relay-hook.sh, relay-statusline.sh and relay-hook-rpc.mjs byte for byte, executable", async () => {
    const installed = await installHookScripts(dir);
    const files = [installed.hookPath, installed.statusLinePath, installed.rpcPath];
    await Promise.all(
      files.map((file) => expect(fs.readFileSync(file, "utf-8")).toMatchFileSnapshot(fixture(`${path.basename(file)}.snap`))),
    );
    files.forEach((file) => expect(fs.statSync(file).mode & 0o777).toBe(0o755));
  });
});

describe("generated settings JSON", () => {
  it("per-agent hook configs", async () => {
    await expect(
      json({
        claude: getClaudeHooksConfig("/h/relay-hook.sh"),
        statusLine: getClaudeStatusLineConfig("/h/relay-statusline.sh"),
        gemini: getGeminiHooksConfig("/h/relay-hook.sh"),
        copilot: getCopilotHooksConfig("/h/relay-hook.sh"),
      }),
    ).toMatchFileSnapshot(fixture("agent-hook-configs.json.snap"));
  });

  it("flaio setup --global / --uninstall plans", async () => {
    const installedMixed = planGlobalSetup(mixedSettings(), scripts);
    await expect(
      json({
        desired: desiredHooks(scripts),
        desiredSpaced: desiredHooks(spacedScripts),
        setupEmpty: planGlobalSetup({}, scripts),
        setupMixed: installedMixed,
        setupTwice: planGlobalSetup(installedMixed.next, scripts),
        setupSpaced: planGlobalSetup(installedMixed.next, spacedScripts),
        uninstallMixed: planGlobalUninstall(mixedSettings()),
        uninstallInstalled: planGlobalUninstall(installedMixed.next),
        uninstallEmpty: planGlobalUninstall({}),
      }),
    ).toMatchFileSnapshot(fixture("global-setup-plans.json.snap"));
  });
});

describe("legacy per-app installer (temp HOME)", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-install-snap-"));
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

  const starts: Record<string, unknown> = {
    fresh: null,
    noHooks: { model: "opus" },
    nullHooks: { hooks: null, model: "opus" },
    onlyLegacy: { hooks: { Stop: [{ hooks: [{ type: "command", command: "node /x/src/stop-hook.js" }] }] }, model: "opus" },
    userAndOld: {
      hooks: {
        PostToolUse: [
          { matcher: "", hooks: [{ type: "command", command: "npx tsx /x/hooks/post-tool-hook.ts", timeout: 15000 }] },
          { matcher: "", hooks: [{ command: "npx tsx /y/hooks/post-tool-hook.ts" }, { type: "command", command: "mine.sh" }] },
        ],
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }] }],
        PermissionRequest: [{ matcher: "", hooks: [{ type: "command", command: "npx tsx /x/hooks/hook.ts", timeout: 600 }] }],
      },
      model: "opus",
    },
  };

  it("install then uninstall writes the same settings files as before", async () => {
    const { installHooks, uninstallHooks } = await import("../../hooks/install.js");
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    const results = Object.entries(starts).map(([name, start]) => {
      fs.rmSync(path.join(home, ".claude"), { recursive: true, force: true });
      if (start !== null) {
        fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
        fs.writeFileSync(settingsPath, JSON.stringify(start));
      }
      lines.push(`== ${name}`);
      installHooks();
      const installed = fs.readFileSync(settingsPath, "utf-8");
      installHooks();
      const again = fs.readFileSync(settingsPath, "utf-8");
      uninstallHooks();
      const removed = fs.readFileSync(settingsPath, "utf-8");
      return { name, installed, again, removed };
    });
    spy.mockRestore();
    const text = json({ results, lines }).split(path.dirname(path.dirname(require.resolve("../../hooks/install.ts")))).join("<src>");
    await expect(text).toMatchFileSnapshot(fixture("legacy-install.json.snap"));
  });
});
