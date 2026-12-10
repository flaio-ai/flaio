import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expandHome, resolveAllowedCwd } from "./paths.js";

let root: string;
let allowed: string;
let outside: string;

beforeEach(() => {
  // realpath: on macOS the temp dir itself sits behind a symlink.
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flaio-orch-paths-")));
  allowed = path.join(root, "allowed");
  outside = path.join(root, "outside");
  fs.mkdirSync(path.join(allowed, "repo", "pkg"), { recursive: true });
  fs.mkdirSync(path.join(outside, "secret"), { recursive: true });
  fs.writeFileSync(path.join(allowed, "file.txt"), "x");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("resolveAllowedCwd", () => {
  it("accepts an allowed directory and anything below it", () => {
    expect(resolveAllowedCwd(allowed, [allowed])).toEqual({ ok: true, path: allowed });
    expect(resolveAllowedCwd(path.join(allowed, "repo", "pkg"), [allowed])).toEqual({
      ok: true,
      path: path.join(allowed, "repo", "pkg"),
    });
    // trailing slash on either side
    expect(resolveAllowedCwd(`${allowed}/repo/`, [`${allowed}/`])).toEqual({ ok: true, path: path.join(allowed, "repo") });
  });

  it("refuses everything when no directory is allowed", () => {
    const r = resolveAllowedCwd(allowed, []);
    expect(r).toMatchObject({ ok: false });
    expect(!r.ok && r.reason).toMatch(/orchestrator\.allowedDirs/);
  });

  it("refuses a directory outside the allowed ones", () => {
    expect(resolveAllowedCwd(outside, [allowed])).toMatchObject({ ok: false, reason: expect.stringMatching(/outside/) });
    expect(resolveAllowedCwd(root, [allowed])).toMatchObject({ ok: false });
  });

  it("refuses a sibling whose name merely starts with an allowed directory's name", () => {
    const sibling = `${allowed}-evil`;
    fs.mkdirSync(sibling);
    expect(resolveAllowedCwd(sibling, [allowed])).toMatchObject({ ok: false });
  });

  it("refuses traversal out of an allowed directory", () => {
    expect(resolveAllowedCwd(path.join(allowed, "..", "outside"), [allowed])).toMatchObject({ ok: false });
    expect(resolveAllowedCwd(`${allowed}/repo/../../outside/secret`, [allowed])).toMatchObject({ ok: false });
    // traversal that stays inside is fine
    expect(resolveAllowedCwd(`${allowed}/repo/../repo/pkg`, [allowed])).toEqual({ ok: true, path: path.join(allowed, "repo", "pkg") });
  });

  it("refuses a symlink inside an allowed directory that points outside", () => {
    fs.symlinkSync(outside, path.join(allowed, "escape"));
    expect(resolveAllowedCwd(path.join(allowed, "escape"), [allowed])).toMatchObject({ ok: false });
    expect(resolveAllowedCwd(path.join(allowed, "escape", "secret"), [allowed])).toMatchObject({ ok: false });
  });

  it("follows a symlink that points into an allowed directory and returns the real path", () => {
    fs.symlinkSync(path.join(allowed, "repo"), path.join(outside, "link"));
    expect(resolveAllowedCwd(path.join(outside, "link"), [allowed])).toEqual({ ok: true, path: path.join(allowed, "repo") });
  });

  it("compares against the real path of an allowed directory given as a symlink", () => {
    const alias = path.join(root, "alias");
    fs.symlinkSync(allowed, alias);
    expect(resolveAllowedCwd(path.join(allowed, "repo"), [alias])).toEqual({ ok: true, path: path.join(allowed, "repo") });
  });

  it("refuses relative paths, missing directories, files and NUL bytes", () => {
    expect(resolveAllowedCwd("repo", [allowed])).toMatchObject({ ok: false, reason: expect.stringMatching(/absolute/) });
    expect(resolveAllowedCwd(path.join(allowed, "nope"), [allowed])).toMatchObject({ ok: false, reason: expect.stringMatching(/does not exist/) });
    expect(resolveAllowedCwd(path.join(allowed, "file.txt"), [allowed])).toMatchObject({ ok: false });
    expect(resolveAllowedCwd(`${allowed}\0/x`, [allowed])).toMatchObject({ ok: false });
  });

  it("ignores allowed entries that are relative or missing", () => {
    expect(resolveAllowedCwd(allowed, ["allowed", path.join(root, "missing")])).toMatchObject({ ok: false });
    expect(resolveAllowedCwd(allowed, ["", path.join(root, "missing"), allowed])).toMatchObject({ ok: true });
  });

  it("expands ~ on both sides", () => {
    expect(expandHome("~", "/home/u")).toBe("/home/u");
    expect(expandHome("~/x", "/home/u")).toBe("/home/u/x");
    expect(expandHome("/a/~", "/home/u")).toBe("/a/~");
    expect(resolveAllowedCwd("~/repo", ["~"], allowed)).toEqual({ ok: true, path: path.join(allowed, "repo") });
  });
});
