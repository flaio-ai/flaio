// ---------------------------------------------------------------------------
// One restart at a time: every `flaio mcp` (one per Claude session) checks the
// daemon when it starts, so the first to find it outdated takes a lock file in
// the run folder and the others skip. A lock older than the limit is stale.
// ---------------------------------------------------------------------------

import fs from "node:fs/promises";
import path from "node:path";

export const RESTART_LOCK_MAX_AGE_MS = 60_000;

export const restartLockPath = (home: string): string => path.join(home, ".config", "flaio", "run", "daemon-restart.lock");

const createExclusive = (file: string, now: number): Promise<boolean> =>
  fs
    .writeFile(file, String(now), { flag: "wx", mode: 0o600 })
    .then(() => true)
    .catch(() => false);

const lockAgeMs = (file: string, now: number): Promise<number> =>
  fs
    .stat(file)
    .then((stat) => now - stat.mtimeMs)
    .catch(() => Number.POSITIVE_INFINITY);

/** True when this process now holds the lock; false when another restart is under way. Never throws. */
export function acquireRestartLock(home: string, now: number): Promise<boolean> {
  const file = restartLockPath(home);
  return fs
    .mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    .then(() => createExclusive(file, now))
    .then((created) =>
      created
        ? true
        : lockAgeMs(file, now).then((age) =>
            age < RESTART_LOCK_MAX_AGE_MS
              ? false
              : fs
                  .rm(file, { force: true })
                  .then(() => createExclusive(file, now)),
          ),
    )
    .catch(() => false);
}
