// mergeSettingsFile against temp files only (the PoC from the local audit: a
// settings.json with a comment and deny rules came out holding only Flaio's hooks).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deepMergeHooks, mergeSettingsFile, unparseableBackupPath, unquotedCommand } from "./settings-merge.js";
import { getCopilotHooksConfig, getGeminiHooksConfig } from "./hook-scripts.js";

let dir: string;
let file: string;
const PATCH = { hooks: { Stop: [{ hooks: [{ type: "command", command: "/x/relay-hook.sh Stop" }] }] } };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-settings-merge-"));
  file = path.join(dir, "settings.json");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("mergeSettingsFile", () => {
  it("never replaces a settings file it cannot parse: it is kept byte for byte, copied aside, and the merge is refused", async () => {
    const broken = '{\n  // keep my rules\n  "permissions": { "deny": ["Bash(rm -rf *)"] }\n}\n';
    fs.writeFileSync(file, broken);
    await expect(mergeSettingsFile(file, PATCH)).rejects.toThrow(/Flaio did not change .*settings\.json.*Fix the file/);
    expect(fs.readFileSync(file, "utf-8")).toBe(broken);
    const backup = unparseableBackupPath(file, Buffer.from(broken));
    expect(fs.readFileSync(backup, "utf-8")).toBe(broken);

    await expect(mergeSettingsFile(file, PATCH)).rejects.toThrow(backup);
    expect(fs.readdirSync(dir).filter((f) => f.includes("unparseable"))).toHaveLength(1);
  });

  it("creates a new file 0600 and keeps an existing file's mode", async () => {
    await mergeSettingsFile(file, PATCH);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);

    const other = path.join(dir, "existing.json");
    fs.writeFileSync(other, JSON.stringify({ model: "opus" }), { mode: 0o640 });
    fs.chmodSync(other, 0o640);
    await mergeSettingsFile(other, PATCH);
    expect(fs.statSync(other).mode & 0o777).toBe(0o640);
    expect(JSON.parse(fs.readFileSync(other, "utf-8"))).toEqual({ model: "opus", ...PATCH });
  });

  it("writes through a symlinked settings file: the link survives and its target is updated", async () => {
    const dotfiles = path.join(dir, "dotfiles");
    fs.mkdirSync(dotfiles);
    const real = path.join(dotfiles, "claude-settings.json");
    fs.writeFileSync(real, JSON.stringify({ model: "opus" }), { mode: 0o644 });
    fs.chmodSync(real, 0o644);
    fs.symlinkSync(real, file);
    await mergeSettingsFile(file, PATCH);
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(file)).toBe(real);
    expect(JSON.parse(fs.readFileSync(real, "utf-8"))).toEqual({ model: "opus", ...PATCH });
    expect(fs.statSync(real).mode & 0o777).toBe(0o644);
    expect(fs.readdirSync(dir).filter((f) => f.includes("flaio-tmp"))).toEqual([]);
  });

  it("keeps the user's hooks and settings and replaces only entries with the same command", async () => {
    const user = { matcher: "", hooks: [{ type: "command", command: "mine.sh" }] };
    const oldOurs = { type: "command", command: "/x/relay-hook.sh Stop" };
    fs.writeFileSync(file, JSON.stringify({ permissions: { deny: ["X"] }, hooks: { Stop: [user, oldOurs] } }));
    await mergeSettingsFile(file, PATCH);
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({
      permissions: { deny: ["X"] },
      hooks: { Stop: [user, PATCH.hooks.Stop[0]] },
    });
  });
});

describe("deepMergeHooks", () => {
  it("does not change its inputs", () => {
    const target = { hooks: { Stop: [{ command: "a" }] }, nested: { a: 1 } };
    const snapshot = structuredClone(target);
    deepMergeHooks(target, { hooks: { Stop: [{ command: "b" }] }, nested: { b: 2 } });
    expect(target).toEqual(snapshot);
  });
});

describe("getClaudeHooksConfig quoting", () => {
  it("quotes a hook path with a space (a home directory like /Users/a b)", async () => {
    const { getClaudeHooksConfig } = await import("./claude-hooks-config.js");
    const config = getClaudeHooksConfig("/Users/a b/.config/flaio/hooks/relay-hook.sh") as {
      hooks: Record<string, { hooks: { command: string }[] }[]>;
    };
    expect(config.hooks.Stop?.[0]?.hooks[0]?.command).toBe('"/Users/a b/.config/flaio/hooks/relay-hook.sh" Stop');
  });
});

describe("hook paths with spaces (Gemini and Copilot, as for Claude)", () => {
  const spaced = "/Users/Jane Doe/.config/flaio/hooks/relay-hook.sh";

  it("quotes the hook path, so a space cannot split it into another command", () => {
    const gemini = getGeminiHooksConfig(spaced) as { hooks: Record<string, Array<{ command: string }>> };
    const copilot = getCopilotHooksConfig(spaced) as { hooks: Record<string, Array<{ command: string }>> };
    expect(gemini.hooks.SessionStart?.[0]?.command).toBe(`"${spaced}"`);
    expect(copilot.hooks.sessionStart?.[0]?.command).toBe(`"${spaced}" sessionStart`);
    // Plain paths stay bare.
    expect((getGeminiHooksConfig("/h/relay-hook.sh") as { hooks: Record<string, Array<{ command: string }>> }).hooks.SessionStart?.[0]?.command).toBe(
      "/h/relay-hook.sh",
    );
  });

  it("the quoted entry replaces the unquoted one an older Flaio wrote", () => {
    const old = { hooks: { sessionStart: [{ type: "command", command: `${spaced} sessionStart` }, { type: "command", command: "mine.sh" }] } };
    const merged = deepMergeHooks(old, getCopilotHooksConfig(spaced)) as { hooks: Record<string, Array<{ command: string }>> };
    expect(merged.hooks.sessionStart?.map((h) => h.command)).toEqual(["mine.sh", `"${spaced}" sessionStart`]);
    expect(unquotedCommand(`"/a \\"b\\"/x.sh" ev`)).toBe('/a "b"/x.sh ev');
  });
});
