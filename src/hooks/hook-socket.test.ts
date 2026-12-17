import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { exportHookSocketEnv, fallbackHookSocketDir, getHookSocketPath, inodeOf, linkSocketAside } from "./hook-socket.js";

describe("hook socket files", () => {
  let dir: string;
  const savedEnv = process.env.FLAIO_HOOK_SOCKET;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-hook-socket-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    if (savedEnv === undefined) delete process.env.FLAIO_HOOK_SOCKET;
    else process.env.FLAIO_HOOK_SOCKET = savedEnv;
  });

  it("inodeOf reads the inode of an existing file and is null for a missing one", () => {
    const file = path.join(dir, "a");
    fs.writeFileSync(file, "");
    expect(inodeOf(file)).toBe(fs.statSync(file).ino);
    expect(inodeOf(path.join(dir, "missing"))).toBeNull();
  });

  it("linkSocketAside hard-links the file to <path>.keep-<pid>", () => {
    const file = path.join(dir, "hooks.sock");
    fs.writeFileSync(file, "");
    const kept = linkSocketAside(file, 42);
    expect(kept).toBe(`${file}.keep-42`);
    expect(inodeOf(`${file}.keep-42`)).toBe(inodeOf(file));
  });

  it("linkSocketAside is null when there is no file, or the link already exists", () => {
    const file = path.join(dir, "hooks.sock");
    expect(linkSocketAside(file, 42)).toBeNull();
    fs.writeFileSync(file, "");
    fs.writeFileSync(`${file}.keep-42`, "");
    expect(linkSocketAside(file, 42)).toBeNull();
  });

  it("exportHookSocketEnv sets FLAIO_HOOK_SOCKET", () => {
    exportHookSocketEnv(path.join(dir, "x.sock"));
    expect(process.env.FLAIO_HOOK_SOCKET).toBe(path.join(dir, "x.sock"));
  });

  it.skipIf(typeof process.getuid !== "function")(
    "clients use the default /tmp socket only when its dir is ours and closed to others, else the fallback",
    () => {
      const savedTmp = process.env.TMPDIR;
      delete process.env.FLAIO_HOOK_SOCKET;
      process.env.TMPDIR = dir;
      try {
        const sockDir = path.join(dir, `flaio-${process.getuid?.()}`);
        fs.mkdirSync(sockDir, { mode: 0o755 });
        fs.chmodSync(sockDir, 0o755);
        expect(getHookSocketPath()).toBe(path.join(fallbackHookSocketDir(), "hooks.sock"));
        fs.chmodSync(sockDir, 0o700);
        expect(getHookSocketPath()).toBe(path.join(sockDir, "hooks.sock"));
      } finally {
        if (savedTmp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = savedTmp;
      }
    },
  );
});
