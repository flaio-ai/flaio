// ---------------------------------------------------------------------------
// The daemon's relay connection: the headless runner's RelayLink
// (src/runner/relay-link.ts) plus what a long-lived process needs and a
// one-job runner does not: cli_auth with the user's stored login, token
// renewal, ping/pong and reconnects with backoff.
// ---------------------------------------------------------------------------

import { RelayToCliMsgSchema } from "../relay/relay-message-schemas.js";
import type { CliToRelayMsg, RelayToCliMsg } from "../relay/relay-protocol.js";
import type { ConnectRelay, RelayLink } from "../runner/relay-link.js";

export type TokenRefresh = { ok: true; token: string } | { ok: false; reason: string };

export interface DaemonRelayDeps {
  connect: ConnectRelay;
  relayUrl(): string;
  /** Stored access token (re-read every attempt: another flaio process may have renewed it). */
  getToken(): string | null;
  /** Renew the access token with the stored refresh token. */
  refreshToken(): Promise<TokenRefresh>;
  /** Seconds since epoch the token expires at, when known. */
  tokenExpiry(token: string): number | null;
  onMessage(msg: RelayToCliMsg): void;
  /** Authenticated (again): register sessions. */
  onReady(): void;
  log?(line: string): void;
  now?(): number;
  setTimer?(fn: () => void, ms: number): { cancel(): void };
}

export const RECONNECT_MIN_MS = 1_000;
export const RECONNECT_MAX_MS = 60_000;

function defaultTimer(fn: () => void, ms: number): { cancel(): void } {
  const t = setTimeout(fn, ms);
  return { cancel: () => clearTimeout(t) };
}

export class DaemonRelayConnection {
  private link: RelayLink | null = null;
  private authenticated = false;
  private stopped = true;
  private attempt = 0;
  private retry: { cancel(): void } | null = null;
  private readonly timer: (fn: () => void, ms: number) => { cancel(): void };

  constructor(private readonly deps: DaemonRelayDeps) {
    this.timer = deps.setTimer ?? defaultTimer;
  }

  get ready(): boolean {
    return this.authenticated && this.link !== null && this.link.open;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.connectOnce();
  }

  stop(): void {
    this.stopped = true;
    this.retry?.cancel();
    this.retry = null;
    this.authenticated = false;
    this.link?.close();
    this.link = null;
  }

  /** Send when authenticated; false (dropped) otherwise. */
  send(msg: CliToRelayMsg): boolean {
    if (!this.ready || !this.link) return false;
    this.link.send(msg);
    return true;
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.min(this.attempt, 6));
    this.attempt = this.attempt + 1;
    this.retry?.cancel();
    this.retry = this.timer(() => {
      this.retry = null;
      void this.connectOnce();
    }, delay);
  }

  private async freshToken(): Promise<string | null> {
    const token = this.deps.getToken();
    if (!token) return null;
    const exp = this.deps.tokenExpiry(token);
    const now = this.deps.now?.() ?? Date.now();
    if (exp === null || exp * 1000 - now > 30_000) return token;
    const renewed = await this.deps.refreshToken();
    if (renewed.ok) return renewed.token;
    this.deps.log?.(`token renewal failed (${renewed.reason})`);
    return null;
  }

  private async connectOnce(): Promise<void> {
    if (this.stopped) return;
    const token = await this.freshToken().catch((err: unknown) => {
      this.deps.log?.(`token check failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });
    if (!token) {
      // Not logged in (or the login expired): try again later; `flaio login` fixes it.
      this.scheduleReconnect();
      return;
    }
    const link = await this.openLink();
    if (!link) {
      this.scheduleReconnect();
      return;
    }
    if (this.stopped) {
      link.close();
      return;
    }
    this.link = link;
    this.authenticated = false;
    link.onMessage((raw) => this.handleRaw(link, raw));
    link.onClose((reason) => {
      if (this.link !== link) return;
      this.deps.log?.(`relay connection ${reason}`);
      this.link = null;
      this.authenticated = false;
      this.scheduleReconnect();
    });
    link.send({ type: "cli_auth", token });
  }

  /** Connect to the relay; null (logged) when it fails. */
  private async openLink(): Promise<RelayLink | null> {
    try {
      return await this.deps.connect(this.deps.relayUrl());
    } catch (err) {
      this.deps.log?.(err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  private handleRaw(link: RelayLink, raw: unknown): void {
    const parsed = RelayToCliMsgSchema.safeParse(raw);
    if (!parsed.success) return;
    const msg = parsed.data as RelayToCliMsg;
    switch (msg.type) {
      case "relay_auth_ok":
        this.authenticated = true;
        this.attempt = 0;
        this.deps.log?.("relay: authenticated");
        this.deps.onReady();
        return;
      case "relay_auth_fail":
        this.deps.log?.(`relay: auth failed (${msg.reason})`);
        this.authenticated = false;
        // Renew once, then reconnect; a dead login keeps backing off until `flaio login`.
        void this.deps
          .refreshToken()
          .catch(() => ({ ok: false as const, reason: "error" }))
          .finally(() => link.close());
        return;
      case "relay_ping":
        link.send({ type: "cli_pong" });
        return;
      default:
        if (this.authenticated) this.deps.onMessage(msg);
    }
  }
}
