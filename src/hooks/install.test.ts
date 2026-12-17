// Legacy `npx tsx` hook cleanup. Every file lives in a temp dir; the user's real settings are never read.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeLegacyHooks } from "./install.js";

let dir: string;
let settingsPath: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-legacy-hooks-"));
  settingsPath = path.join(dir, "settings.json");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const LEGACY_PERMISSION = "npx tsx /usr/local/lib/node_modules/flaio-cli/dist/hooks/hook.ts";
const LEGACY_POST_TOOL = "npx tsx /usr/local/lib/node_modules/flaio-cli/dist/hooks/post-tool-hook.ts";
const LEGACY_NOTIFICATION = "npx tsx /Users/u/GitHub/code-relay/src/hooks/notification-hook.ts";
const CURRENT_FLAIO = "/Users/u/.config/flaio/hooks/relay-hook.sh PermissionRequest";
const USER_NPX = "npx tsx /Users/u/other/src/hooks/hook.ts";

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
});
