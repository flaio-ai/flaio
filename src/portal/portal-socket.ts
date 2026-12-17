// Where the portal socket lives: a per-user, owner-only directory
// (~/.config/flaio/run, next to the daemon socket), never the shared /tmp.
// Clients only connect when that directory is ours and closed to others, so
// another local user can't stand in for the Flaio app.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPrivateDir } from "../config/private-dir.js";

/** Directory of the portal socket. */
export function portalSocketDir(): string {
  return path.join(os.homedir(), ".config", "flaio", "run");
}

/** Path of the portal socket. */
export function portalSocketPath(): string {
  return path.join(portalSocketDir(), "portal.sock");
}

/** True when the portal socket exists in a directory owned by this user and closed to others. */
export function isPortalSocketAvailable(): boolean {
  return isPrivateDir(portalSocketDir()) && fs.existsSync(portalSocketPath());
}
