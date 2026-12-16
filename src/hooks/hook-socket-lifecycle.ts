// Binding, releasing and checking the HookServer's unix socket
// (hook-server.ts): the private socket directory, listening with an
// owner-only umask, closing without unlinking a socket that is not ours, and
// the periodic self-heal check.

import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { makeDebugLog } from "../connectors/debug.js";
import { HOOK_SOCKET_NAME, ensurePrivateSocketDir, fallbackHookSocketDir, linkSocketAside } from "./hook-socket.js";

const debugLog = makeDebugLog("hooks");

/**
 * Make sure the socket's directory exists (owner-only) and return the path to
 * bind. A caller-supplied path's directory is the caller's responsibility (it
 * may be e.g. /tmp itself); the default directory falls back to one under our
 * own config dir when it is unusable (e.g. owned by another user).
 */
export function prepareSocketDir(socketPath: string, usesDefaultDir: boolean): string {
  if (!usesDefaultDir) {
    fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    return socketPath;
  }
  try {
    ensurePrivateSocketDir(path.dirname(socketPath));
    return socketPath;
  } catch (err) {
    // Clients find the fallback via FLAIO_HOOK_SOCKET, exported by the server.
    const fallback = fallbackHookSocketDir();
    ensurePrivateSocketDir(fallback);
    const fallbackPath = path.join(fallback, HOOK_SOCKET_NAME);
    debugLog(`hooks: ${err instanceof Error ? err.message : String(err)} Using ${fallbackPath} instead.`);
    return fallbackPath;
  }
}

/**
 * Listen on `socketPath`, removing a stale file there first (no live server:
 * checked by the caller, or a per-process path left by a crashed process with
 * our pid). `onListening` runs as soon as the server listens.
 */
export function listenOnSocket(
  socketPath: string,
  onConnection: (conn: net.Socket) => void,
  onListening: (server: net.Server) => void,
): Promise<void> {
  try {
    fs.unlinkSync(socketPath);
  } catch {
    // Doesn't exist — fine
  }

  return new Promise((resolve, reject) => {
    const server = net.createServer(onConnection);

    server.once("error", reject);

    // Set restrictive umask before listen so the socket is created
    // with owner-only permissions (no race window)
    const oldUmask = process.umask(0o077);
    server.listen(socketPath, () => {
      process.umask(oldUmask);
      server.off("error", reject);
      server.on("error", (err) => debugLog(`hooks: server error: ${err.message}`));
      onListening(server);
      resolve();
    });
  });
}

/**
 * Close `server`. Closing a unix socket server makes libuv unlink its path
 * by name, so a file there that is not ours (another process bound its own
 * socket after ours was removed) is hard-linked aside first and put back.
 * Returns a promise that settles when every connection has ended.
 */
export function releaseSocketServer(server: net.Server, socketPath: string, ours: boolean): Promise<void> {
  const kept = ours ? null : linkSocketAside(socketPath);
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  if (kept) {
    try {
      fs.renameSync(kept, socketPath);
    } catch {
      // Best effort: the other process can still be reached by its pid path.
    }
  } else if (ours) {
    try {
      fs.unlinkSync(socketPath);
    } catch {
      // Already removed by close()
    }
  }
  return closed;
}

/** Run `check` every `intervalMs` (unref'd; failures are logged). Null when the interval is off. */
export function startHealTimer(intervalMs: number, check: () => Promise<unknown>): NodeJS.Timeout | null {
  if (intervalMs <= 0) return null;
  const timer = setInterval(() => {
    void check().catch((err: unknown) => {
      debugLog(`hooks: socket check failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }, intervalMs);
  timer.unref();
  return timer;
}
