// Legacy `npx tsx` hook cleanup. Every file lives in a temp dir; the user's real settings are never read.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeLegacyHooks } from "./install.js";

let dir: string;
let settingsPath: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-hooks-"));
  settingsPath = path.join(dir, "settings.json");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const LEGACY_PERMISSION = "npx tsx /usr/local/lib/node_modules/flaio-cli/dist/hooks/hook.ts";
const LEGACY_POST_TOOL = "npx tsx /usr/local/lib/node_modules/flaio-cli/dist/hooks/post-tool-hook.ts";
const LEGACY_NOTIFICATION = "npx tsx /Users/u/GitHub/code-relay/src/hooks/notification-hook.ts";
const CURRENT_FLAIO = "/Users/u/.config/flaio/hooks/relay-hook.sh PermissionRequest";
/** A user's own hook in the legacy format whose script exists (outside any Flaio package): kept. */
const USER_SCRIPT = path.join(os.tmpdir(), "legacy-user-hook-test", "other", "src", "hooks", "hook.ts");
const USER_NPX = `npx tsx ${USER_SCRIPT}`;
fs.mkdirSync(path.dirname(USER_SCRIPT), { recursive: true });
fs.writeFileSync(USER_SCRIPT, "// the user's own hook\n");

function settingsWithLegacyHooks(): Record<string, unknown> {
  return {
    model: "opus",
    permissions: { deny: ["Bash(rm -rf *)"] },
    hooks: {
      PermissionRequest: [
        { matcher: "", hooks: [{ type: "command", command: LEGACY_PERMISSION, timeout: 600 }] },
        { matcher: "", hooks: [{ type: "command", command: CURRENT_FLAIO }] },
      ],
      PostToolUse: [
        { matcher: "", hooks: [{ type: "command", command: LEGACY_POST_TOOL, timeout: 10 }, { type: "command", command: "mine.sh" }] },
      ],
      Notification: [{ matcher: "", hooks: [{ type: "command", command: LEGACY_NOTIFICATION, timeout: 10 }] }],
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: USER_NPX }] }],
    },
  };
}

describe("removeLegacyHooks", () => {
  it("removes only Flaio's legacy npx hooks, keeps the user's hooks and Flaio's current ones, and backs up first", async () => {
    fs.writeFileSync(settingsPath, JSON.stringify(settingsWithLegacyHooks()), { mode: 0o640 });
    const result = await removeLegacyHooks(settingsPath, new Date("2026-12-17T00:00:00Z"));

    expect(result.removed).toHaveLength(3);
    expect(result.backup).not.toBeNull();
    expect(JSON.parse(fs.readFileSync(result.backup ?? "", "utf-8"))).toEqual(settingsWithLegacyHooks());

    const text = fs.readFileSync(settingsPath, "utf-8");
    expect(text).not.toContain("flaio-cli/dist/hooks");
    expect(text).not.toContain("code-relay/src/hooks");
    expect(JSON.parse(text)).toEqual({
      model: "opus",
      permissions: { deny: ["Bash(rm -rf *)"] },
      hooks: {
        PermissionRequest: [{ matcher: "", hooks: [{ type: "command", command: CURRENT_FLAIO }] }],
        PostToolUse: [{ matcher: "", hooks: [{ type: "command", command: "mine.sh" }] }],
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: USER_NPX }] }],
      },
    });
    expect(fs.statSync(settingsPath).mode & 0o777).toBe(0o640);
  });

  it("changes nothing when there is no legacy hook (or no file)", async () => {
    await expect(removeLegacyHooks(settingsPath)).resolves.toEqual({ removed: [], backup: null });
    expect(fs.existsSync(settingsPath)).toBe(false);

    const clean = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: USER_NPX }] }] } });
    fs.writeFileSync(settingsPath, clean);
    await expect(removeLegacyHooks(settingsPath)).resolves.toEqual({ removed: [], backup: null });
    expect(fs.readFileSync(settingsPath, "utf-8")).toBe(clean);
  });

  it("refuses an unparseable settings file and leaves it byte for byte", async () => {
    const broken = `{\n  // my comment\n  "permissions": { "deny": ["Bash(curl *)"] },\n  "hooks": { "PostToolUse": [{ "hooks": [{ "command": "${LEGACY_POST_TOOL}" }] }] }\n}\n`;
    fs.writeFileSync(settingsPath, broken);
    await expect(removeLegacyHooks(settingsPath)).rejects.toThrow();
    expect(fs.readFileSync(settingsPath, "utf-8")).toBe(broken);
  });

  it("recognises every legacy format that shipped, and only Flaio's", async () => {
    const clone = path.join(dir, "my-fork");
    fs.mkdirSync(path.join(clone, "src", "hooks"), { recursive: true });
    fs.writeFileSync(path.join(clone, "package.json"), JSON.stringify({ name: "code-relay" }));
    const project = path.join(dir, "notes");
    fs.mkdirSync(path.join(project, "src", "hooks"), { recursive: true });
    fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "notes" }));

    const ours = [
      "npx tsx /Users/u/old/agent-manager/src/hooks/hook.ts",
      "npx tsx /Users/u/GitHub/Flaio/src/hooks/post-tool-hook.ts",
      "npx tsx /Users/u/Code-Relay/src/hooks/stop-hook.ts",
      "npx tsx /opt/homebrew/lib/node_modules/flaio-cli/dist/hooks/notification-hook.ts",
      `npx tsx ${path.join(clone, "src", "hooks", "hook.ts")}`,
      "node /Users/u/code-relay/src/hook.js",
    ];
    fs.writeFileSync(path.join(project, "src", "hooks", "hook.ts"), "// notes hook\n");
    const users = [
      USER_NPX,
      `npx tsx ${path.join(project, "src", "hooks", "hook.ts")}`,
      "node /Users/u/flaio-notes/x/hooks/hook.js",
      "npx tsx /Users/u/flaio/src/hooks/hook.ts --extra",
      "bash -c 'npx tsx /Users/u/flaio/src/hooks/hook.ts'",
    ];
    const entries = [...ours, ...users].map((command) => ({ hooks: [{ type: "command", command }] }));
    fs.writeFileSync(settingsPath, JSON.stringify({ hooks: { PostToolUse: entries } }));

    const result = await removeLegacyHooks(settingsPath);
    expect(result.removed, result.removed.join("\n")).toHaveLength(ours.length);
    const left = JSON.parse(fs.readFileSync(settingsPath, "utf-8")) as { hooks: { PostToolUse: { hooks: { command: string }[] }[] } };
    expect(left.hooks.PostToolUse.map((e) => e.hooks[0]?.command)).toEqual(users);
  });

  it("removes a legacy-format hook whose script is gone, whatever its path says (npx would run the project's tsx)", async () => {
    const gone = [
      "npx tsx /Users/u/old-tools/src/hooks/hook.ts",
      "npx tsx /Users/u/renamed/dist/hooks/post-tool-hook.ts",
      `npx tsx ${path.join(dir, "deleted", "src", "hooks", "notification-hook.ts")}`,
    ];
    const kept = [USER_NPX, "npx tsx ./src/hooks/hook.ts", "npx tsx /Users/u/old-tools/src/hooks/hook.ts --flag", "npx tsx /Users/u/old-tools/src/hooks/other.ts"];
    const entries = [...gone, ...kept].map((command) => ({ hooks: [{ type: "command", command }] }));
    fs.writeFileSync(settingsPath, JSON.stringify({ hooks: { PostToolUse: entries } }));

    const result = await removeLegacyHooks(settingsPath);
    expect(result.removed, result.removed.join("\n")).toHaveLength(gone.length);
    const left = JSON.parse(fs.readFileSync(settingsPath, "utf-8")) as { hooks: { PostToolUse: { hooks: { command: string }[] }[] } };
    expect(left.hooks.PostToolUse.map((e) => e.hooks[0]?.command)).toEqual(kept);
  });
});

describe("removeLegacyHooks: only a script that is really gone", () => {
  it("keeps an entry whose script cannot be checked (permission denied), removes one that does not exist", async () => {
    if (process.getuid?.() === 0) return; // root reads through any mode
    const locked = path.join(dir, "locked");
    fs.mkdirSync(path.join(locked, "src", "hooks"), { recursive: true });
    fs.writeFileSync(path.join(locked, "src", "hooks", "hook.ts"), "");
    const unreadable = `npx tsx ${path.join(locked, "src", "hooks", "hook.ts")}`;
    const gone = `npx tsx ${path.join(dir, "gone", "src", "hooks", "hook.ts")}`;
    fs.writeFileSync(settingsPath, JSON.stringify({ hooks: { PostToolUse: [unreadable, gone].map((command) => ({ hooks: [{ type: "command", command }] })) } }));
    fs.chmodSync(locked, 0o000);
    try {
      const result = await removeLegacyHooks(settingsPath);
      expect(result.removed).toEqual([`PostToolUse: remove ${gone}`]);
    } finally {
      fs.chmodSync(locked, 0o755);
    }
  });
});
