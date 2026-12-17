// ---------------------------------------------------------------------------
// The file system and process side of ./stable-command.ts: what this process
// was started with, and a PathProbe over the real disk.
// ---------------------------------------------------------------------------

import fs from "node:fs";
import os from "node:os";
import type { CommandInputs, PathProbe } from "./stable-command.js";

function realpathOrNull(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function isExecutableFile(p: string): boolean {
  try {
    if (!fs.statSync(p).isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export const diskProbe: PathProbe = { realpath: realpathOrNull, isExecutableFile };

/** The system temp folders, as given and with links resolved (macOS /tmp is /private/tmp). */
function tempFolders(): string[] {
  const given = ["/tmp", "/var/tmp", os.tmpdir()];
  return [...new Set([...given, ...given.map((dir) => realpathOrNull(dir) ?? dir)])];
}

export function currentCommandInputs(env: NodeJS.ProcessEnv = process.env): CommandInputs {
  return {
    argv1: process.argv[1],
    execPath: process.execPath,
    pathEnv: env.PATH ?? "",
    tmpDirs: tempFolders(),
    platform: process.platform,
    cwd: process.cwd(),
  };
}
