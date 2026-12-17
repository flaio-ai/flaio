// Hook socket files: where the socket lives, whether a server answers on it,
// and which socket file is ours. Used by the HookServer (hook-server.ts) and
// the observer daemon.

import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { isPrivateDir } from "../config/private-dir.js";

/** File name of the shared hook socket. */
export const HOOK_SOCKET_NAME = "hooks.sock";

/** Stable per-user id for the socket dir name (uid on POSIX, else the user name). */
function userTag(): string {
  if (typeof process.getuid === "function") return String(process.getuid());
  try {
    return os.userInfo().username.replace(/[^A-Za-z0-9_.-]/g, "_") || "user";
  } catch {
    return "user";
  }
}

/**
 * Default socket directory: per user, so two users on one machine never share
 * (or fight over) it. `<tmpdir>/flaio-<uid>` — on macOS tmpdir is already
 * per-user; on Linux it is /tmp, hence the uid suffix.
 */
export function defaultHookSocketDir(): string {
  return path.join(os.tmpdir(), `flaio-${userTag()}`);
}

/**
 * Fallback directory when the default one is unusable (e.g. another user
 * pre-created /tmp/flaio-<uid>): under the user's own config dir. Kept short —
 * unix socket paths are limited to ~104 bytes.
 */
export function fallbackHookSocketDir(): string {
  return path.join(os.homedir(), ".config", "flaio", "run");
}

/** Default socket path of the in-process hook server (without env override). */
export function defaultHookSocketPath(): string {
  return path.join(defaultHookSocketDir(), HOOK_SOCKET_NAME);
}

/** @deprecated Use getHookSocketPath() — it honours FLAIO_HOOK_SOCKET. */
export const HOOK_SOCKET_PATH = defaultHookSocketPath();

/**
 * Socket path every client (hook scripts, the Stop hook, `flaio mcp`, spawn
 * config) connects to. `FLAIO_HOOK_SOCKET` overrides the default; the running
 * HookServer exports it into the Flaio process env on start, so every child
 * (agents and their hooks) resolves the very path the server listens on.
 */
export function getHookSocketPath(): string {
  return process.env.FLAIO_HOOK_SOCKET || trustedDefaultHookSocketPath();
}

/**
 * The default socket, but only when its directory is ours and closed to
 * others: on Linux it sits in the shared /tmp, where another user could have
 * created it to receive our permission requests and MCP tokens. Otherwise the
 * fallback the server itself moves to (~/.config/flaio/run).
 */
export function trustedDefaultHookSocketPath(): string {
  const preferred = defaultHookSocketDir();
  const dir = isPrivateDir(preferred) ? preferred : fallbackHookSocketDir();
  return path.join(dir, HOOK_SOCKET_NAME);
}

/**
 * Create (or validate) the default socket directory. It may live in the shared
 * system temp dir (Linux), so another local user could pre-create it (or a
 * symlink to their own dir); mkdir's `mode` only applies on creation. If they
 * own it they can unlink our socket and bind their own, receiving
 * FLAIO_MCP_TOKEN and tool payloads and forging permission replies. Refuse to
 * use a directory we don't own; tighten permissions on one we do.
 */
export function ensurePrivateSocketDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32" || typeof process.getuid !== "function") return;
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid()) {
    throw new Error(
      `Refusing to use hook socket directory ${dir}: it is not a directory owned by the current user. Remove it and restart Flaio.`,
    );
  }
  if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

/**
 * Whether a server is accepting connections on `socketPath` right now. A
 * missing file, a stale socket (ECONNREFUSED) or no answer within `timeoutMs`
 * all count as "not live".
 */
export function isSocketLive(socketPath: string, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    // Settling twice is harmless: resolve, clearTimeout and destroy are idempotent.
    const done = (live: boolean) => {
      clearTimeout(timer);
      conn.destroy();
      resolve(live);
    };
    const conn = net.createConnection(socketPath);
    const timer = setTimeout(() => done(false), timeoutMs);
    conn.once("connect", () => done(true));
    conn.once("error", () => done(false));
  });
}

/** The socket path a second Flaio process uses next to a live one: never the shared name. */
export function perProcessSocketPath(sharedPath: string, pid: number = process.pid): string {
  const ext = path.extname(sharedPath) || ".sock";
  const base = path.basename(sharedPath, path.extname(sharedPath));
  return path.join(path.dirname(sharedPath), `${base}-${pid}${ext}`);
}

/** Inode of the file at `p`, or null when it does not exist. */
export function inodeOf(p: string): number | null {
  try {
    return fs.statSync(p).ino;
  } catch {
    return null;
  }
}

/**
 * Hard-link a socket file that is not ours aside (`<path>.keep-<pid>`), so
 * closing our server (which unlinks the path by name) can put it back.
 * Null when there is no file or the link fails.
 */
export function linkSocketAside(socketPath: string, pid: number = process.pid): string | null {
  if (inodeOf(socketPath) === null) return null;
  const kept = `${socketPath}.keep-${pid}`;
  try {
    fs.linkSync(socketPath, kept);
    return kept;
  } catch {
    return null;
  }
}

/** Export the socket path to this process's env, so spawned agents and their hooks connect to it. */
export function exportHookSocketEnv(socketPath: string): void {
  // eslint-disable-next-line functional/immutable-data -- process env is the hand-off to child processes
  process.env.FLAIO_HOOK_SOCKET = socketPath;
}
