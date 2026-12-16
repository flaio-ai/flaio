import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { EventEmitter } from "node:events";
import { makeDebugLog } from "../connectors/debug.js";

const debugLog = makeDebugLog("hooks");

const SOCKET_NAME = "hooks.sock";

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
  return path.join(defaultHookSocketDir(), SOCKET_NAME);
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
  return process.env.FLAIO_HOOK_SOCKET || defaultHookSocketPath();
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
    let settled = false;
    const done = (live: boolean) => {
      if (settled) return;
      settled = true;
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
function inodeOf(p: string): number | null {
  try {
    return fs.statSync(p).ino;
  } catch {
    return null;
  }
}

export interface HookMessage {
  /**
   * `mcp_tool_call` — a tool call forwarded by the `flaio mcp` stdio server.
   * Payload: { token, tool, input, cwd }. Authenticated by the per-session
   * token (see src/mcp/session-registry.ts); unauthenticated calls are refused.
   */
  type: "permission_request" | "post_tool_use" | "stop" | "notification" | "mcp_tool_call";
  payload: Record<string, unknown>;
}

export interface HookResponse {
  type: "permission_reply" | "ack" | "mcp_tool_result";
  payload: Record<string, unknown>;
}

export interface HookServerOptions {
  /** Override the unix socket path (tests, multiple instances). */
  socketPath?: string;
  /**
   * Export the socket path as FLAIO_HOOK_SOCKET into this process's env on
   * start, so spawned agents/hooks connect to it. Default: true when no
   * explicit socketPath is given (the app's hook server).
   */
  exportEnv?: boolean;
  /**
   * How often to check that the socket file is still the one this server
   * bound, and rebind it when it is gone (see checkSocket). Default 30 s;
   * 0 turns the periodic check off.
   */
  healIntervalMs?: number;
}

/** Result of HookServer.checkSocket(). */
export type HookSocketCheck = "ok" | "rebound" | "moved" | "not_running";

const DEFAULT_HEAL_INTERVAL_MS = 30_000;

/**
 * Unix socket IPC server that hooks connect to.
 * Runs inside the flaio process.
 */
export class HookServer extends EventEmitter {
  private server: net.Server | null = null;
  private path: string;
  private readonly usesDefaultDir: boolean;
  private readonly exportEnv: boolean;
  private readonly healIntervalMs: number;
  private healTimer: NodeJS.Timeout | null = null;
  private healing: Promise<HookSocketCheck> | null = null;
  /** Inode of the socket file this server created; stop() unlinks only that file. */
  private boundInode: number | null = null;

  constructor(opts: HookServerOptions = {}) {
    super();
    const envPath = process.env.FLAIO_HOOK_SOCKET || undefined;
    this.path = opts.socketPath ?? envPath ?? defaultHookSocketPath();
    // Only the built-in default dir gets the ownership check + fallback; a
    // caller- or env-supplied path's directory is the caller's responsibility.
    this.usesDefaultDir = opts.socketPath === undefined && envPath === undefined;
    this.exportEnv = opts.exportEnv ?? opts.socketPath === undefined;
    this.healIntervalMs = opts.healIntervalMs ?? DEFAULT_HEAL_INTERVAL_MS;
  }

  get socketPath(): string {
    return this.path;
  }

  async start(): Promise<void> {
    // Ensure socket directory exists (owner-only). A caller-supplied path's
    // directory is the caller's responsibility (it may be e.g. /tmp itself).
    if (this.usesDefaultDir) {
      try {
        ensurePrivateSocketDir(path.dirname(this.path));
      } catch (err) {
        // Default dir unusable (e.g. owned by another user): use a dir under
        // our own config dir instead of failing startup. Clients find it via
        // FLAIO_HOOK_SOCKET, exported below.
        const fallback = fallbackHookSocketDir();
        ensurePrivateSocketDir(fallback);
        this.path = path.join(fallback, SOCKET_NAME);
        debugLog(`hooks: ${err instanceof Error ? err.message : String(err)} Using ${this.path} instead.`);
      }
    } else {
      fs.mkdirSync(path.dirname(this.path), { recursive: true, mode: 0o700 });
    }
    // Another Flaio process (a second TUI, a daemon) may already serve this
    // path. Unlinking its socket would silently cut its agents off (their MCP
    // calls would reach us and fail with an unknown token), so take a path of
    // our own instead. Only a stale socket (nobody answering) is replaced.
    if (await isSocketLive(this.path)) {
      const shared = this.path;
      this.path = perProcessSocketPath(shared);
      debugLog(`hooks: ${shared} is served by another Flaio process; using ${this.path}`);
    }
    if (this.exportEnv) process.env.FLAIO_HOOK_SOCKET = this.path;
    await this.bind(this.path);

    if (this.healIntervalMs > 0) {
      this.healTimer = setInterval(() => {
        void this.checkSocket().catch((err: unknown) => {
          debugLog(`hooks: socket check failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      }, this.healIntervalMs);
      this.healTimer.unref();
    }
  }

  /**
   * Make sure clients can still reach this server. When the socket file was
   * removed or replaced (another process, a temp-dir cleaner), rebind:
   *   - at the same path when nobody else answers there, so agents already
   *     running (whose env points at it) reconnect on their next call;
   *   - at hooks-<pid>.sock when another process serves the path; only agents
   *     spawned from now on reach it there.
   * Runs every healIntervalMs; callers may also run it when a client reports
   * that it could not connect. Concurrent calls share one check.
   */
  checkSocket(): Promise<HookSocketCheck> {
    if (!this.healing) {
      this.healing = this.heal().finally(() => {
        this.healing = null;
      });
    }
    return this.healing;
  }

  private async heal(): Promise<HookSocketCheck> {
    const server = this.server;
    if (!server) return "not_running";
    if (this.boundInode !== null && inodeOf(this.path) === this.boundInode) return "ok";

    const lost = this.path;
    let target = lost;
    let result: HookSocketCheck = "rebound";
    if (await isSocketLive(lost)) {
      target = perProcessSocketPath(lost);
      result = "moved";
    }
    if (this.server !== server) return "ok"; // stopped or rebound meanwhile

    // Stop listening on the orphaned handle (connections in flight, such as a
    // pending permission request, finish on it) without touching a file that
    // is not ours, then listen again.
    this.releaseServer(server, lost, false);
    this.server = null;
    this.boundInode = null;
    this.path = target;
    if (this.exportEnv) process.env.FLAIO_HOOK_SOCKET = target;
    await this.bind(target);
    debugLog(`hooks: socket ${lost} was removed or replaced; ${result === "moved" ? `moved to ${target}` : "rebound it"}`);
    return result;
  }

  /** Listen on `socketPath` (removing a stale file there first). */
  private bind(socketPath: string): Promise<void> {
    // Remove a stale socket file (no live server: checked by the caller, or a
    // per-process path left by a crashed process with our pid).
    try {
      fs.unlinkSync(socketPath);
    } catch {
      // Doesn't exist — fine
    }

    return new Promise((resolve, reject) => {
      const server = net.createServer((conn) => {
        this.handleConnection(conn);
      });

      server.once("error", reject);

      // Set restrictive umask before listen so the socket is created
      // with owner-only permissions (no race window)
      const oldUmask = process.umask(0o077);
      server.listen(socketPath, () => {
        process.umask(oldUmask);
        server.off("error", reject);
        server.on("error", (err) => debugLog(`hooks: server error: ${err.message}`));
        this.server = server;
        this.boundInode = inodeOf(socketPath);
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
  private releaseServer(server: net.Server, socketPath: string, ours: boolean): Promise<void> {
    let kept: string | null = null;
    if (!ours && inodeOf(socketPath) !== null) {
      kept = `${socketPath}.keep-${process.pid}`;
      try {
        fs.linkSync(socketPath, kept);
      } catch {
        kept = null;
      }
    }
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

  async stop(): Promise<void> {
    if (this.healTimer) {
      clearInterval(this.healTimer);
      this.healTimer = null;
    }
    const server = this.server;
    if (!server) return;
    this.server = null;
    const ours = this.boundInode !== null && inodeOf(this.path) === this.boundInode;
    this.boundInode = null;
    await this.releaseServer(server, this.path, ours);
  }

  private safeWrite(conn: net.Socket, data: string): void {
    if (!conn.destroyed && conn.writable) {
      conn.write(data);
    }
  }

  private handleConnection(conn: net.Socket): void {
    let buffer = "";

    conn.on("error", () => {
      conn.destroy();
    });

    conn.on("data", (chunk) => {
      buffer += chunk.toString();

      // Messages are newline-delimited JSON
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg: HookMessage = JSON.parse(line);
          this.handleMessage(msg, conn);
        } catch {
          this.safeWrite(conn, JSON.stringify({ type: "error", payload: { message: "Invalid JSON" } }) + "\n");
        }
      }
    });
  }

  private handleMessage(msg: HookMessage, conn: net.Socket): void {
    switch (msg.type) {
      case "permission_request": {
        // Emit to let the app handle this
        this.emit("permission_request", msg.payload, (response: HookResponse) => {
          this.safeWrite(conn, JSON.stringify(response) + "\n");
          conn.end();
        });
        break;
      }
      case "post_tool_use": {
        this.emit("post_tool_use", msg.payload);
        this.safeWrite(conn, JSON.stringify({ type: "ack", payload: {} }) + "\n");
        conn.end();
        break;
      }
      case "stop": {
        this.emit("stop", msg.payload);
        this.safeWrite(conn, JSON.stringify({ type: "ack", payload: {} }) + "\n");
        conn.end();
        break;
      }
      case "notification": {
        this.emit("notification", msg.payload);
        this.safeWrite(conn, JSON.stringify({ type: "ack", payload: {} }) + "\n");
        conn.end();
        break;
      }
      case "mcp_tool_call": {
        void this.handleMcpToolCall(msg.payload, conn);
        break;
      }
    }
  }

  private async handleMcpToolCall(payload: Record<string, unknown>, conn: net.Socket): Promise<void> {
    let result: Record<string, unknown>;
    try {
      // Lazy import: hook scripts import this module too and must stay light.
      const { handleMcpToolCall } = await import("../mcp/bridge.js");
      result = await handleMcpToolCall(payload);
    } catch (err) {
      result = { ok: false, code: "error", error: err instanceof Error ? err.message : String(err) };
    }
    if (result.ok) this.emit("mcp_tool_call", { tool: payload.tool });
    const response: HookResponse = { type: "mcp_tool_result", payload: result };
    this.safeWrite(conn, JSON.stringify(response) + "\n");
    conn.end();
  }
}

/**
 * Client function used by hooks to send messages to flaio.
 * Returns the response, or null if the server isn't running.
 */
export async function sendToHookServer(
  msg: HookMessage,
  timeoutMs = 10000,
  socketPath: string = getHookSocketPath(),
): Promise<HookResponse | null> {
  if (!fs.existsSync(socketPath)) return null;

  return new Promise((resolve) => {
    const conn = net.createConnection(socketPath);
    let buffer = "";
    const timeout = setTimeout(() => {
      conn.destroy();
      resolve(null);
    }, timeoutMs);

    conn.on("connect", () => {
      conn.write(JSON.stringify(msg) + "\n");
    });

    conn.on("data", (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const response: HookResponse = JSON.parse(line);
          clearTimeout(timeout);
          conn.destroy();
          resolve(response);
          return;
        } catch {
          // Continue
        }
      }
    });

    conn.on("error", () => {
      clearTimeout(timeout);
      resolve(null);
    });
  });
}
