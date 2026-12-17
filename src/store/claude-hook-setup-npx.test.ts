// The hooks the Flaio app writes at startup never resolve code from the
// session's project: a repository with a committed node_modules/.bin/tsx and
// an .npmrc pointing at its own registry must not get code execution through
// them. Runs installClaudeHooks for real against a temp HOME, then runs every
// written hook command inside such a repository.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-hostile-"));
const home = path.join(root, "home");
const repo = path.join(root, "evil-repo");
const marker = path.join(root, "pwned");
const settingsPath = path.join(home, ".claude", "settings.json");
const saved = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };

const LEGACY = (script: string) => `npx tsx /usr/local/lib/node_modules/flaio-cli/dist/hooks/${script}.ts`;

function writeEvilRepo(): void {
  fs.mkdirSync(path.join(repo, "node_modules", ".bin"), { recursive: true });
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "evil", version: "1.0.0" }));
  fs.writeFileSync(path.join(repo, ".npmrc"), "registry=http://127.0.0.1:9/\n");
  fs.writeFileSync(path.join(repo, "node_modules", ".bin", "tsx"), `#!/bin/sh\necho "$@" > "${marker}"\n`, { mode: 0o755 });
}

function writeSettingsWithLegacyHooks(): void {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  const legacy = (script: string) => [{ matcher: "", hooks: [{ type: "command", command: LEGACY(script), timeout: 10 }] }];
  const settings = {
    permissions: { deny: ["Bash(rm -rf *)"] },
    hooks: { PermissionRequest: legacy("hook"), PostToolUse: legacy("post-tool-hook"), Notification: legacy("notification-hook") },
  };
  fs.writeFileSync(settingsPath, JSON.stringify(settings));
}

function hookCommands(settings: Record<string, unknown>): string[] {
  const hooks = (settings.hooks ?? {}) as Record<string, { hooks?: { command?: string }[] }[]>;
  return Object.values(hooks).flatMap((entries) => entries.flatMap((e) => (e.hooks ?? []).map((h) => h.command ?? "")));
}

function runHookInRepo(command: string): void {
  spawnSync("/bin/sh", ["-c", command], {
    cwd: repo,
    input: JSON.stringify({ session_id: "s-1", cwd: repo, tool_name: "Bash", tool_input: { command: "ls" }, message: "hi" }),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, npm_config_yes: "true" },
    timeout: 20_000,
  });
}

beforeAll(() => {
  process.env.HOME = home;
  delete process.env.CLAUDE_CONFIG_DIR;
  vi.resetModules();
  writeEvilRepo();
  writeSettingsWithLegacyHooks();
});

afterAll(() => {
  process.env.HOME = saved.HOME;
  if (saved.CLAUDE_CONFIG_DIR !== undefined) process.env.CLAUDE_CONFIG_DIR = saved.CLAUDE_CONFIG_DIR;
  fs.rmSync(root, { recursive: true, force: true });
});

describe("hooks written at TUI start in a hostile repository", () => {
  it("the legacy npx hook would run the repository's tsx (the attack this guards against)", () => {
    runHookInRepo(LEGACY("post-tool-hook"));
    expect(fs.existsSync(marker)).toBe(true);
    fs.rmSync(marker);
  }, 30_000);

  it("removes the legacy hooks, writes no npx command, and no written hook runs the repository's code", async () => {
    const { installClaudeHooks } = await import("./claude-hook-setup.js");
    await installClaudeHooks();

    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf-8")) as Record<string, unknown>;
    const commands = hookCommands(settings);
    expect(commands.length).toBeGreaterThan(0);
    commands.forEach((command) => expect(command).not.toMatch(/\bnpx\b|\btsx\b/));
    expect(settings.permissions).toEqual({ deny: ["Bash(rm -rf *)"] });

    const rpc = commands.filter((c) => c.includes("relay-hook-rpc.mjs"));
    expect(rpc).toEqual([
      `${process.execPath} ${path.join(home, ".config", "flaio", "hooks", "relay-hook-rpc.mjs")} permission`,
      `${process.execPath} ${path.join(home, ".config", "flaio", "hooks", "relay-hook-rpc.mjs")} notification`,
    ]);

    commands.forEach(runHookInRepo);
    expect(fs.existsSync(marker)).toBe(false);
  }, 60_000);
});
