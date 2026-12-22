// The real file system, clock and service manager behind ensureDaemonCurrent.

import fs from "node:fs/promises";
import os from "node:os";
import { defaultDaemonSocketPath } from "../agents/sideband/hook-scripts.js";
import { describeFreshness, ensureDaemonCurrent, type FreshnessDeps, type FreshnessResult } from "./daemon-freshness.js";
import { acquireRestartLock } from "./daemon-restart-lock.js";
import { runCommand } from "./setup-command.js";
import { servicePlatform } from "./service.js";
import { diskProbe } from "./stable-command-io.js";

function realDeps(version: string): FreshnessDeps {
  const entry = process.argv[1];
  return {
    home: os.homedir(),
    uid: process.getuid?.() ?? 0,
    platform: servicePlatform(),
    run: runCommand,
    ownVersion: version,
    socketPath: process.env.FLAIO_DAEMON_SOCKET ?? defaultDaemonSocketPath(),
    entryScript: entry ? diskProbe.realpath(entry) : null,
    readServiceFile: (file) => fs.readFile(file, "utf-8").catch(() => null),
    now: () => Date.now(),
    acquireLock: acquireRestartLock,
  };
}

/** Check the daemon against this CLI's version and restart it when they differ. Never throws. */
export function checkDaemonFreshness(version: string): Promise<FreshnessResult> {
  return Promise.resolve()
    .then(() => ensureDaemonCurrent(realDeps(version)))
    .catch((err: unknown) => ({ action: "failed" as const, to: version, reason: err instanceof Error ? err.message : String(err) }));
}

/** The `flaio status` line, after the check. */
export function daemonFreshnessLine(version: string): Promise<string> {
  return checkDaemonFreshness(version).then(describeFreshness);
}
