// Owner-only directories, against temp dirs only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensurePrivateDir, isPrivateDir, tightenPrivateDir, tightenPrivateDirSync } from "./private-dir.js";
import { installHookScripts } from "../agents/sideband/hook-scripts.js";

const posix = typeof process.getuid === "function" && process.platform !== "win32";
let root: string;
const modeOf = (p: string): number => fs.statSync(p).mode & 0o777;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-private-dir-"));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe.skipIf(!posix)("private directories", () => {
  it("tightens an existing 0755 directory to 0700 (async and sync)", async () => {
    const a = path.join(root, "a");
    const b = path.join(root, "b");
    fs.mkdirSync(a, { mode: 0o755 });
    fs.mkdirSync(b, { mode: 0o755 });
    fs.chmodSync(a, 0o755);
    fs.chmodSync(b, 0o755);
    expect(isPrivateDir(a)).toBe(false);
    await tightenPrivateDir(a);
    tightenPrivateDirSync(b);
    expect(modeOf(a)).toBe(0o700);
    expect(modeOf(b)).toBe(0o700);
    expect(isPrivateDir(a)).toBe(true);
  });

  it("leaves a symlink alone and never treats it as private", async () => {
    const target = path.join(root, "target");
    fs.mkdirSync(target, { mode: 0o755 });
    fs.chmodSync(target, 0o755);
    const link = path.join(root, "link");
    fs.symlinkSync(target, link);
    await tightenPrivateDir(link);
    expect(modeOf(target)).toBe(0o755);
    expect(isPrivateDir(link)).toBe(false);
    expect(() => ensurePrivateDir(link)).toThrow(/not a directory owned by the current user/);
  });

  it("ensurePrivateDir creates 0700 directories, parents included", () => {
    const deep = path.join(root, "x", "y");
    ensurePrivateDir(deep);
    expect(modeOf(deep)).toBe(0o700);
    expect(modeOf(path.join(root, "x"))).toBe(0o700);
  });

  it("installHookScripts creates ~/.config/flaio 0700 and tightens an existing 0755 one", async () => {
    const fresh = path.join(root, "fresh", ".config", "flaio", "hooks");
    await installHookScripts(fresh);
    expect(modeOf(path.dirname(fresh))).toBe(0o700);
    expect(modeOf(fresh)).toBe(0o700);

    const old = path.join(root, "old", ".config", "flaio");
    fs.mkdirSync(old, { recursive: true, mode: 0o755 });
    fs.chmodSync(old, 0o755);
    await installHookScripts(path.join(old, "hooks"));
    expect(modeOf(old)).toBe(0o700);
  });
});
