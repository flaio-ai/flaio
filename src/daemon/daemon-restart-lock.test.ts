import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireRestartLock, restartLockPath, RESTART_LOCK_MAX_AGE_MS } from "./daemon-restart-lock.js";

const homes: string[] = [];
afterEach(() => homes.splice(0).forEach((h) => fs.rmSync(h, { recursive: true, force: true })));

function tempHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-lock-"));
  homes.push(home);
  return home;
}

describe("acquireRestartLock", () => {
  it("lets exactly one of several simultaneous callers take it", async () => {
    const home = tempHome();
    const results = await Promise.all(Array.from({ length: 6 }, () => acquireRestartLock(home, Date.now())));
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("refuses while the lock is fresh", async () => {
    const home = tempHome();
    expect(await acquireRestartLock(home, Date.now())).toBe(true);
    expect(await acquireRestartLock(home, Date.now() + 10_000)).toBe(false);
  });

  it("replaces a lock older than the limit", async () => {
    const home = tempHome();
    expect(await acquireRestartLock(home, Date.now())).toBe(true);
    expect(await acquireRestartLock(home, Date.now() + RESTART_LOCK_MAX_AGE_MS + 1000)).toBe(true);
    expect(fs.existsSync(restartLockPath(home))).toBe(true);
  });

  it("returns false instead of throwing when the folder cannot be made", async () => {
    const home = tempHome();
    fs.writeFileSync(path.join(home, ".config"), "a file where a folder should be");
    expect(await acquireRestartLock(home, Date.now())).toBe(false);
  });
});
