import http from "node:http";
import { once } from "node:events";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getConfigDir } from "../config/config.js";
import { settingsStore } from "../store/settings-store.js";
import {
  identifyCliUser,
  clearCliUser,
  trackCliEvent,
} from "../analytics/index.js";
import { setSentryUser, clearSentryUser } from "../analytics/sentry.js";

/**
 * Run the browser-based OAuth login flow:
 * 1. Start a local HTTP server on a random port
 * 2. Open the browser to the auth page with ?port=<port>
 * 3. Wait for the browser to redirect back with ?token=<accessToken>&refresh=<refreshToken>
 * 4. Store tokens in settings and shut down the server
 */
export async function login(
  opts: { quiet?: boolean } = {},
): Promise<{ success: boolean; error?: string }> {
  const server = http.createServer();

  // Listen on random available port
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    return { success: false, error: "Failed to bind local server" };
  }
  const port = addr.port;

  const authBaseUrl = process.env.AUTH_URL || settingsStore.getState().config.relay.authUrl;
  const authUrl = `${authBaseUrl}?port=${port}`;
  // Inside the TUI, writing to stdout would scribble over the screen.
  if (!opts.quiet) {
    process.stdout.write(`Opening browser to authenticate...\n`);
    process.stdout.write(`If the browser doesn't open, visit:\n  ${authUrl}\n\n`);
  }

  // Open browser (best-effort — works on macOS, Linux, Windows)
  openBrowser(authUrl);

  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      server.close();
      resolve({ success: false, error: "Login timed out (5 minutes)" });
    }, 5 * 60 * 1000);

    server.on("request", (req, res) => {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);

      if (url.pathname === "/callback") {
        const token = url.searchParams.get("token");
        const refreshToken = url.searchParams.get("refresh");

        if (!token) {
          res.writeHead(400, { "Content-Type": "text/html" });
          res.end("<h2>Missing token. Please try again.</h2>");
          return;
        }

        // Store tokens
        settingsStore.getState().updateRelay({
          authToken: token,
          refreshToken: refreshToken ?? undefined,
        });

        // Success page
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Flaio — Authenticated</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0f0f1a;
      color: #e6edf3;
      display: flex;
      justify-content: center;
      align-items: center;
      min-height: 100vh;
    }
    .card {
      background: rgba(255, 255, 255, 0.05);
      border: 1px solid rgba(255, 255, 255, 0.1);
      border-radius: 16px;
      padding: 48px;
      text-align: center;
      max-width: 400px;
    }
    .check {
      width: 48px;
      height: 48px;
      background: rgba(34, 197, 94, 0.15);
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      margin: 0 auto 24px;
    }
    .check svg { width: 24px; height: 24px; color: #22c55e; }
    h1 { font-size: 20px; font-weight: 600; margin-bottom: 8px; }
    p { font-size: 14px; color: #8b949e; line-height: 1.5; }
    .brand { font-size: 12px; color: #484f58; margin-top: 32px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="check">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <polyline points="20 6 9 17 4 12"></polyline>
      </svg>
    </div>
    <h1>You're in</h1>
    <p>You can close this tab and return to your terminal.</p>
    <p class="brand">Flaio</p>
  </div>
</body>
</html>`);

        // Identify user in analytics
        const uid = extractUidFromToken(token);
        if (uid) {
          identifyCliUser(uid);
          setSentryUser(uid);
        }
        trackCliEvent("cli_auth_completed");

        clearTimeout(timeout);
        server.close();
        resolve({ success: true });
      } else {
        res.writeHead(404);
        res.end("Not found");
      }
    });
  });
}

/**
 * Clear stored auth tokens, then tell the server to revoke the session.
 *
 * The local tokens are gone when this function returns; the returned promise
 * only covers the server call, which is best-effort (offline logout still
 * works; the session then expires on the server after 30 unused days).
 */
export function logout(): Promise<void> {
  clearCliUser();
  clearSentryUser();
  const refreshToken =
    settingsStore.getState().reloadTokens()?.refreshToken ??
    settingsStore.getState().config.relay.refreshToken;
  settingsStore.getState().updateRelay({
    authToken: undefined,
    refreshToken: undefined,
  });
  if (!refreshToken) return Promise.resolve();
  return fetch(process.env.CLI_TOKEN_URL || CLI_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "revoke", refresh_token: refreshToken }),
    signal: AbortSignal.timeout(5_000),
  }).then(
    () => undefined,
    () => undefined,
  );
}

/**
 * Check if the user has a stored auth token.
 */
export function isLoggedIn(): boolean {
  const { config } = settingsStore.getState();
  return !!config.relay.authToken;
}

/**
 * Get the stored auth token, or null if not logged in.
 */
export function getAuthToken(): string | null {
  const { config } = settingsStore.getState();
  return config.relay.authToken ?? null;
}

/** Base URL for the CLI token endpoint. */
const CLI_TOKEN_URL = "https://flaio.ai/api/auth/cli-token";

export type RefreshResult =
  | { ok: true; token: string }
  /**
   * `rejected`: the server refused the refresh token, so only a new login
   * helps. `network`: the server could not be reached; worth retrying.
   */
  | { ok: false; reason: "no-refresh-token" | "rejected" | "network" };

/** Seconds of validity an access token must have left to be reused as is. */
const REUSE_MARGIN_S = 60;

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 15_000;

/** A refresh token the server has refused; asking again cannot succeed. */
let rejectedRefreshToken: string | null = null;
let inFlight: Promise<RefreshResult> | null = null;

function refreshLockPath(): string {
  return path.join(getConfigDir(), "auth-refresh.lock");
}

/**
 * Take the cross-process refresh lock. Refresh tokens are single-use, so two
 * Flaio processes refreshing at once would leave one of them with a dead
 * token. Returns a release function; if the lock cannot be had in time the
 * caller proceeds without it (a stuck lock must not block sign-in forever).
 */
async function acquireRefreshLock(): Promise<() => void> {
  const lock = refreshLockPath();
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
      fs.mkdirSync(lock);
      return () => {
        try { fs.rmdirSync(lock); } catch { /* already gone */ }
      };
    } catch {
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
          fs.rmdirSync(lock);
          continue;
        }
      } catch { /* released meanwhile — try again */ }
      if (Date.now() > deadline) return () => {};
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

function isUsable(token: string | undefined): token is string {
  if (!token) return false;
  const exp = getTokenExpiry(token);
  return exp != null && exp - Date.now() / 1000 > REUSE_MARGIN_S;
}

/** True when the stored access token has not expired yet. */
export function hasUsableAccessToken(): boolean {
  settingsStore.getState().reloadTokens();
  return isUsable(settingsStore.getState().config.relay.authToken);
}

async function doRefresh(): Promise<RefreshResult> {
  const before = settingsStore.getState().config.relay.authToken;
  const release = await acquireRefreshLock();
  try {
    // Another Flaio process may have refreshed (or the user may have logged
    // in again) since this one read the file. If so, use what it stored.
    const stored = settingsStore.getState().reloadTokens();
    const refreshToken = stored
      ? stored.refreshToken
      : settingsStore.getState().config.relay.refreshToken;
    if (stored && stored.authToken !== before && isUsable(stored.authToken)) {
      return { ok: true, token: stored.authToken };
    }
    if (!refreshToken) return { ok: false, reason: "no-refresh-token" };
    if (refreshToken === rejectedRefreshToken) return { ok: false, reason: "rejected" };

    let res: Response;
    try {
      res = await fetch(process.env.CLI_TOKEN_URL || CLI_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
        }),
        // Shorter than LOCK_STALE_MS, so a hung request cannot outlive the lock.
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      return { ok: false, reason: "network" };
    }

    if (res.status === 400 || res.status === 401) {
      rejectedRefreshToken = refreshToken;
      return { ok: false, reason: "rejected" };
    }
    if (!res.ok) return { ok: false, reason: "network" };

    let data: { token?: string; refreshToken?: string };
    try {
      data = (await res.json()) as { token?: string; refreshToken?: string };
    } catch {
      return { ok: false, reason: "network" };
    }
    if (!data.token) return { ok: false, reason: "network" };

    // Persist the new tokens (refresh token is rotated)
    settingsStore.getState().updateRelay({
      authToken: data.token,
      refreshToken: data.refreshToken ?? refreshToken,
    });
    return { ok: true, token: data.token };
  } finally {
    release();
  }
}

/**
 * Get a fresh access token, saying why when that fails.
 *
 * Safe to call from several places and several processes at once: calls in
 * this process share one request, and processes take turns through a lock
 * and pick up each other's result from the config file.
 */
export function refreshAuthTokenDetailed(): Promise<RefreshResult> {
  inFlight ??= doRefresh().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/**
 * Refresh the access token using the stored refresh token.
 * Returns the new access token, or null if refresh failed.
 */
export async function refreshAuthToken(): Promise<string | null> {
  const result = await refreshAuthTokenDetailed();
  return result.ok ? result.token : null;
}

/**
 * Extract UID from JWT payload WITHOUT signature verification.
 *
 * This is intentional: the CLI only decodes tokens it received from our own
 * auth server / Firebase. Signature verification happens server-side when the
 * token is used to authenticate the WebSocket connection. These helpers are
 * convenience extractors for display / local logic only — never for
 * authorization decisions.
 */
export function extractUidFromToken(token: string): string | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString());
    return (payload.user_id as string) ?? (payload.sub as string) ?? null;
  } catch {
    return null;
  }
}

/** uid of the signed-in account (from the stored token, display/selection only), or null. */
export function getCurrentUid(): string | null {
  const token = getAuthToken();
  return token ? extractUidFromToken(token) : null;
}

export function getTokenExpiry(token: string): number | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString());
    return typeof payload.exp === "number" ? payload.exp : null;
  } catch {
    return null;
  }
}

export function extractEmailFromToken(token: string): string | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString());
    return (payload.email as string) ?? null;
  } catch {
    return null;
  }
}

function openBrowser(url: string): void {
  const [cmd, args]: [string, string[]] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];

  execFile(cmd, args, () => {
    // Best effort — ignore errors
  });
}
