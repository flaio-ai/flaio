// flaio setup --global / --uninstall. EVERYTHING runs against a temp HOME and
// CLAUDE_CONFIG_DIR with a fake command runner: never the real ~/.claude.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  claudePaths,
  desiredHooks,
  hasGlobalSetup,
  isFlaioHookCommand,
  planGlobalSetup,
  planGlobalUninstall,
  readSettingsFile,
  type ClaudeSettings,
  type CommandResult,
} from "./global-setup.js";
import { runGlobalSetup, runGlobalUninstall, type SetupDeps } from "./setup-command.js";
import { getClaudeHooksConfig } from "../agents/sideband/claude-hooks-config.js";
import { launchdPlist, systemdUnit } from "./service.js";

const scripts = { hookPath: "/h/.config/flaio/hooks/relay-hook.sh", rpcPath: "/h/.config/flaio/hooks/relay-hook-rpc.mjs", nodePath: "/usr/local/bin/node" };

/** What the spike found in a real user's settings (read only): three relay hooks per event plus the npx tsx hooks. */
function legacySettings(): ClaudeSettings {
  const relay = (event: string) => [
    { matcher: "", hooks: [{ type: "command", command: "/Users/u/.config/code-relay/hooks/relay-hook.sh" }] },
    { matcher: "", hooks: [{ type: "command", command: "/Users/u/.config/flaio/hooks/relay-hook.sh" }] },
    { matcher: "", hooks: [{ type: "command", command: `/Users/u/.config/flaio/hooks/relay-hook.sh ${event}` }] },
    { matcher: "", hooks: [{ type: "command", command: `/Users/u/.config/flaio/hooks/relay-hook.sh ${event}` }] },
  ];
  return {
    model: "opus",
    permissions: { allow: ["Bash(ls:*)"] },
    statusLine: { type: "command", command: "/Users/u/.config/flaio/hooks/relay-statusline.sh" },
    hooks: {
      PreToolUse: [
        ...relay("PreToolUse"),
        { matcher: "Bash", hooks: [{ type: "command", command: "/Users/u/bin/my-guard.sh" }] },
      ],
      PermissionRequest: [
        ...relay("PermissionRequest"),
        { matcher: "", hooks: [{ type: "command", command: "npx tsx /Users/u/GitHub/BlueFunctor/code-relay/src/hooks/hook.ts", timeout: 310000 }] },
      ],
      PostToolUse: [
        ...relay("PostToolUse"),
        { matcher: "", hooks: [{ type: "command", command: "npx tsx /Users/u/GitHub/BlueFunctor/code-relay/src/hooks/post-tool-hook.ts", timeout: 15000 }] },
      ],
      Notification: [
        { matcher: "", hooks: [{ type: "command", command: "npx tsx /Users/u/GitHub/BlueFunctor/code-relay/src/hooks/notification-hook.ts", timeout: 15000 }] },
        { matcher: "", hooks: [{ type: "command", command: "osascript -e 'display notification \"done\"'" }] },
      ],
      Stop: [{ hooks: [{ type: "command", command: "/Users/u/.config/flaio/hooks/relay-hook.sh Stop" }] }],
    },
  };
}

describe("isFlaioHookCommand", () => {
  it("recognises every Flaio and code-relay hook", () => {
    for (const c of [
      "/Users/u/.config/code-relay/hooks/relay-hook.sh",
      "/Users/u/.config/flaio/hooks/relay-hook.sh PreToolUse",
      '"/Users/a b/.config/flaio/hooks/relay-hook.sh" Stop',
      "npx tsx /Users/u/GitHub/BlueFunctor/code-relay/src/hooks/hook.ts",
      "npx tsx /x/code-relay/src/hooks/notification-hook.ts",
      "/usr/local/bin/node /Users/u/.config/flaio/hooks/relay-hook-rpc.mjs permission",
      "node /Users/u/code-relay/src/hook.js",
    ]) {
      expect(isFlaioHookCommand(c), c).toBe(true);
    }
  });

  it("leaves the user's own hooks alone", () => {
    for (const c of [
      "/Users/u/bin/my-guard.sh",
      "osascript -e 'x'",
      "npx tsx /Users/u/other/src/hooks/hook.ts",
      "/Users/u/relay-hook.sh",
      "node /Users/u/flaio-notes/x/hooks/hook.js",
    ]) {
      expect(isFlaioHookCommand(c), c).toBe(false);
    }
  });
});

describe("planGlobalSetup", () => {
  it("replaces all Flaio hooks (legacy paths, duplicates, npx tsx) with one entry per event", () => {
    const plan = planGlobalSetup(legacySettings(), scripts);
    const hooks = plan.next.hooks as Record<string, { matcher?: string; hooks: { command: string; timeout?: number; async?: boolean; asyncRewake?: boolean }[] }[]>;
    // User hooks survive, Flaio's appear exactly once.
    expect(hooks.PreToolUse).toEqual([
      { matcher: "Bash", hooks: [{ type: "command", command: "/Users/u/bin/my-guard.sh" }] },
      { matcher: "", hooks: [{ type: "command", command: "/h/.config/flaio/hooks/relay-hook.sh PreToolUse", timeout: 5 }] },
    ]);
    expect(hooks.Notification?.[0]?.hooks[0]?.command).toContain("osascript");
    expect(JSON.stringify(plan.next)).not.toMatch(/code-relay|npx tsx|310000|15000/);
    expect(hooks.PermissionRequest).toEqual([
      {
        matcher: "",
        hooks: [
          { type: "command", command: "/h/.config/flaio/hooks/relay-hook.sh PermissionRequest", timeout: 5 },
          { type: "command", command: "/usr/local/bin/node /h/.config/flaio/hooks/relay-hook-rpc.mjs permission", timeout: 600 },
        ],
      },
    ]);
    expect(hooks.Stop?.[0]?.hooks[1]).toMatchObject({ command: expect.stringContaining("await-reply"), async: true, asyncRewake: true, timeout: 3600 });
    expect(hooks.SessionStart?.[0]?.hooks[1]?.command).toContain("session-start");
    // Everything else is untouched.
    expect(plan.next.model).toBe("opus");
    expect(plan.next.statusLine).toEqual(legacySettings().statusLine);
    expect(plan.changes.some((c) => c.includes("remove npx tsx"))).toBe(true);
    expect(hasGlobalSetup(plan.next)).toBe(true);
    expect(hasGlobalSetup(legacySettings())).toBe(false);
    // The app's own hooks (no global setup) also run the permission helper: they are not global setup.
    const appHooks = getClaudeHooksConfig("/h/.config/flaio/hooks/relay-hook.sh", { rpcPath: "/h/.config/flaio/hooks/relay-hook-rpc.mjs", nodePath: "/usr/local/bin/node" });
    expect(JSON.stringify(appHooks)).toContain("relay-hook-rpc.mjs permission");
    expect(hasGlobalSetup(appHooks)).toBe(false);
  });

  it("is idempotent", () => {
    const once = planGlobalSetup(legacySettings(), scripts).next;
    const twice = planGlobalSetup(once, scripts);
    expect(twice.changes).toEqual([]);
    expect(twice.next).toEqual(once);
  });

  it("uninstall restores settings that had no Flaio hooks", () => {
    const original: ClaudeSettings = {
      model: "sonnet",
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/Users/u/bin/my-guard.sh" }] }] },
    };
    const installed = planGlobalSetup(original, scripts).next;
    expect(planGlobalUninstall(installed).next).toEqual(original);
    expect(planGlobalUninstall(planGlobalSetup({}, scripts).next).next).toEqual({});
    expect(planGlobalUninstall(original).changes).toEqual([]);
  });

  it("quotes paths with spaces", () => {
    const hooks = desiredHooks({ ...scripts, hookPath: "/Users/a b/relay-hook.sh" });
    expect(hooks.Stop?.[0]?.hooks[0]?.command).toBe('"/Users/a b/relay-hook.sh" Stop');
  });
});

describe("flaio setup --global / --uninstall (temp HOME + CLAUDE_CONFIG_DIR)", () => {
  let home: string;
  let configDir: string;
  let calls: string[][];
  let lines: string[];

  function deps(overrides: Partial<SetupDeps> = {}): SetupDeps {
    return {
      env: { HOME: home, CLAUDE_CONFIG_DIR: configDir, PATH: "/usr/bin:/bin" },
      run: async (cmd, args): Promise<CommandResult> => {
        calls.push([cmd, ...args]);
        return { code: 0, stdout: "", stderr: "" };
      },
      confirm: async () => true,
      out: (l) => lines.push(l),
      now: () => new Date("2026-12-16T12:00:00.000Z"),
      flaio: { ok: true, flaio: { command: "/usr/local/bin/node", args: ["/opt/flaio/dist/cli.js"] } },
      nodePath: "/usr/local/bin/node",
      servicePath: "/usr/local/bin:/usr/bin:/bin",
      uid: 501,
      platform: "launchd",
      ...overrides,
    };
  }

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "fs-home-"));
    configDir = path.join(home, "claude-config");
    calls = [];
    lines = [];
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("writes only inside the temp dirs", () => {
    expect(claudePaths({ HOME: home, CLAUDE_CONFIG_DIR: configDir }).settingsPath).toBe(path.join(configDir, "settings.json"));
    expect(claudePaths({ HOME: home }).settingsPath).toBe(path.join(home, ".claude", "settings.json"));
  });

  it("removes the same legacy hooks as the TUI start: renamed Flaio clones (package.json) and missing scripts", async () => {
    const clone = path.join(home, "my-fork");
    fs.mkdirSync(path.join(clone, "src", "hooks"), { recursive: true });
    fs.writeFileSync(path.join(clone, "package.json"), JSON.stringify({ name: "flaio-cli" }));
    fs.writeFileSync(path.join(clone, "src", "hooks", "hook.ts"), "");
    const project = path.join(home, "project");
    fs.mkdirSync(path.join(project, "src", "hooks"), { recursive: true });
    fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "project" }));
    fs.writeFileSync(path.join(project, "src", "hooks", "hook.ts"), "");
    const inClone = `npx tsx ${path.join(clone, "src", "hooks", "hook.ts")}`;
    const missing = "npx tsx /Users/u/old-tools/src/hooks/post-tool-hook.ts";
    const users = `npx tsx ${path.join(project, "src", "hooks", "hook.ts")}`;
    const settingsPath = path.join(configDir, "settings.json");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ hooks: { PreToolUse: [inClone, missing, users].map((command) => ({ matcher: "", hooks: [{ type: "command", command }] })) } }),
    );

    await runGlobalSetup({ yes: true, mcp: false, service: false }, deps());
    const commands = JSON.stringify(JSON.parse(fs.readFileSync(settingsPath, "utf-8")));
    expect(commands).not.toContain(inClone);
    expect(commands).not.toContain(missing);
    expect(commands).toContain(users);
  });

  it("asks first, and changes nothing when the answer is no", async () => {
    const settingsPath = path.join(configDir, "settings.json");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(legacySettings()));
    const out = await runGlobalSetup({}, deps({ confirm: async () => false }));
    expect(out.applied).toBe(false);
    expect(JSON.parse(fs.readFileSync(settingsPath, "utf-8"))).toEqual(legacySettings());
    expect(calls).toEqual([]);
    expect(lines.some((l) => l.includes("remove npx tsx"))).toBe(true);
  });

  it("dry run shows the plan and writes nothing", async () => {
    const out = await runGlobalSetup({ dryRun: true }, deps());
    expect(out.changes.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(configDir, "settings.json"))).toBe(false);
  });

  it("installs scripts, settings (with a backup), the user MCP (remove then add) and the service; a second run is a no-op", async () => {
    const settingsPath = path.join(configDir, "settings.json");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(legacySettings()));

    const first = await runGlobalSetup({}, deps());
    expect(first.applied).toBe(true);
    expect(first.backup).toBe(`${settingsPath}.flaio-backup-2026-12-16T12-00-00-000Z`);
    expect(JSON.parse(fs.readFileSync(first.backup ?? "", "utf-8"))).toEqual(legacySettings());
    const written = await readSettingsFile(settingsPath);
    expect(hasGlobalSetup(written)).toBe(true);
    for (const f of ["relay-hook.sh", "relay-hook-rpc.mjs"]) {
      const p = path.join(home, ".config", "flaio", "hooks", f);
      expect(fs.statSync(p).mode & 0o111).not.toBe(0);
      expect(JSON.stringify(written)).toContain(p);
    }
    expect(calls[0]).toEqual(["claude", "mcp", "remove", "--scope", "user", "flaio"]);
    expect(calls[1]?.slice(0, 6)).toEqual(["claude", "mcp", "add-json", "--scope", "user", "flaio"]);
    expect(JSON.parse(calls[1]?.[6] ?? "{}")).toEqual({ type: "stdio", command: "/usr/local/bin/node", args: ["/opt/flaio/dist/cli.js", "mcp"] });
    const plist = path.join(home, "Library", "LaunchAgents", "ai.flaio.daemon.plist");
    expect(fs.readFileSync(plist, "utf-8")).toContain("<string>daemon</string>");
    expect(calls.some((c) => c[0] === "launchctl" && c[1] === "bootstrap" && c[2] === "gui/501")).toBe(true);

    const second = await runGlobalSetup({ yes: true }, deps({ now: () => new Date("2026-12-17T00:00:00.000Z") }));
    expect(second.changes).toEqual([]);
    expect(second.backup).toBeNull();
    expect(await readSettingsFile(settingsPath)).toEqual(written);
  });

  it("uninstall removes Flaio's hooks, the MCP server and the service, and restores the user's settings", async () => {
    const settingsPath = path.join(configDir, "settings.json");
    const original = { model: "sonnet", hooks: { Stop: [{ hooks: [{ type: "command", command: "/Users/u/bin/on-stop.sh" }] }] } };
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(original));
    await runGlobalSetup({ yes: true }, deps());
    calls = [];
    const out = await runGlobalUninstall({ yes: true }, deps({ now: () => new Date("2026-12-18T00:00:00.000Z") }));
    expect(out.applied).toBe(true);
    expect(JSON.parse(fs.readFileSync(settingsPath, "utf-8"))).toEqual(original);
    expect(calls).toContainEqual(["claude", "mcp", "remove", "--scope", "user", "flaio"]);
    expect(calls).toContainEqual(["launchctl", "bootout", "gui/501/ai.flaio.daemon"]);
    expect(fs.existsSync(path.join(home, "Library", "LaunchAgents", "ai.flaio.daemon.plist"))).toBe(false);
  });

  it("refuses to overwrite settings it cannot parse", async () => {
    const settingsPath = path.join(configDir, "settings.json");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(settingsPath, "{ not json");
    await expect(runGlobalSetup({ yes: true }, deps())).rejects.toThrow();
    expect(fs.readFileSync(settingsPath, "utf-8")).toBe("{ not json");
  });

  it("reports a failed MCP registration as a warning, not a crash", async () => {
    const out = await runGlobalSetup(
      { yes: true, service: false },
      deps({ run: async (cmd, args) => (args[1] === "add-json" ? { code: 127, stdout: "", stderr: "claude: not found" } : { code: 0, stdout: "", stderr: "" }) }),
    );
    expect(out.applied).toBe(true);
    expect(out.warnings).toEqual(["claude mcp add-json failed: claude: not found"]);
  });

  it("without a lasting flaio install: hooks still go in, the MCP server and service are skipped with the reason", async () => {
    const reason = "flaio is not installed in a lasting place";
    const out = await runGlobalSetup({ yes: true }, deps({ flaio: { ok: false, reason } }));
    expect(out.applied).toBe(true);
    expect(fs.existsSync(path.join(home, ".config", "flaio", "hooks", "relay-hook.sh"))).toBe(true);
    expect(calls.filter(([cmd]) => cmd === "claude" || cmd === "launchctl")).toEqual([]);
    expect(fs.existsSync(path.join(home, "Library", "LaunchAgents", "ai.flaio.daemon.plist"))).toBe(false);
    expect(out.warnings).toEqual([`User MCP server not registered: ${reason}`, `Background service not installed: ${reason}`]);
    expect(lines).toContain(`Background service: skipped: ${reason}`);
    expect(lines.at(-1)).toContain("stay hidden until flaio is installed globally");
  });

  it("writes the service PATH it was given (node's folder first)", async () => {
    await runGlobalSetup({ yes: true, mcp: false }, deps());
    const plist = fs.readFileSync(path.join(home, "Library", "LaunchAgents", "ai.flaio.daemon.plist"), "utf-8");
    expect(plist).toContain("<string>/usr/local/bin/node</string>");
    expect(plist).toContain("<string>/usr/local/bin:/usr/bin:/bin</string>");
  });

  it("writes a systemd user unit on Linux", async () => {
    await runGlobalSetup({ yes: true, mcp: false }, deps({ platform: "systemd" }));
    const unit = fs.readFileSync(path.join(home, ".config", "systemd", "user", "flaio-daemon.service"), "utf-8");
    expect(unit).toContain("ExecStart=/usr/local/bin/node /opt/flaio/dist/cli.js daemon");
    expect(calls).toContainEqual(["systemctl", "--user", "enable", "--now", "flaio-daemon.service"]);
  });
});

describe("service files and command", () => {
  it("escapes plist values", () => {
    const plist = launchdPlist({ home: "/h", flaio: { command: "/a&b/node", args: [] }, pathEnv: "/bin" });
    expect(plist).toContain("<string>/a&amp;b/node</string>");
  });

  it("quotes systemd arguments with spaces", () => {
    expect(systemdUnit({ flaio: { command: "/a b/node", args: [] }, pathEnv: "/bin" })).toContain('ExecStart="/a b/node" daemon');
  });
});
