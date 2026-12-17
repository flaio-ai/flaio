// The crash-recovery heartbeat file: per user, in Flaio's owner-only run dir
// (~/.config/flaio/run), never the shared /tmp. Opened with O_NOFOLLOW, so a
// symlink planted at its path is neither written through nor read.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensurePrivateDir } from "../config/private-dir.js";

const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const WRITE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | NOFOLLOW;
const READ_FLAGS = fs.constants.O_RDONLY | NOFOLLOW;

/** Directory of the heartbeat file. */
export function heartbeatDir(): string {
  return path.join(os.homedir(), ".config", "flaio", "run");
}

/** Path of the heartbeat file. */
export function heartbeatPath(): string {
  return path.join(heartbeatDir(), "cli-heartbeat.json");
}

/** Write the heartbeat (0600, no-follow). Throws on failure; callers treat it as best effort. */
export function writeHeartbeatFile(content: string): void {
  ensurePrivateDir(heartbeatDir());
  const fd = fs.openSync(heartbeatPath(), WRITE_FLAGS, 0o600);
  try {
    fs.writeFileSync(fd, content, "utf-8");
  } finally {
    fs.closeSync(fd);
  }
}

/** The heartbeat's text, or null when it is missing, a symlink, or unreadable. */
export function readHeartbeatFile(): string | null {
  try {
    const fd = fs.openSync(heartbeatPath(), READ_FLAGS);
    try {
      return fs.readFileSync(fd, "utf-8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** Remove the heartbeat file; a missing one is fine. */
export function removeHeartbeatFile(): void {
  fs.rmSync(heartbeatPath(), { force: true });
}
