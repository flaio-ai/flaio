import { describe, expect, it, vi } from "vitest";
import type { CliToRelayMsg, RelayToCliMsg } from "../relay/relay-protocol.js";
import type { RelayLink } from "../runner/relay-link.js";
import { DaemonRelayConnection, type DaemonRelayDeps } from "./relay-connection.js";

class FakeLink implements RelayLink {
  sent: CliToRelayMsg[] = [];
  open = true;
  private onMsg: ((m: unknown) => void)[] = [];
  private onCl: ((r: string) => void)[] = [];
  send(msg: CliToRelayMsg) {
    this.sent.push(msg);
  }
  onMessage(l: (m: unknown) => void) {
    this.onMsg.push(l);
  }
  onClose(l: (r: string) => void) {
    this.onCl.push(l);
  }
  close() {
    this.open = false;
    for (const l of this.onCl) l("closed (1000)");
  }
  deliver(m: unknown) {
    for (const l of this.onMsg) l(m);
  }
}

function setup(overrides: Partial<DaemonRelayDeps> = {}) {
  const links: FakeLink[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const messages: RelayToCliMsg[] = [];
  const onReady = vi.fn();
  const conn = new DaemonRelayConnection({
    connect: async () => {
      const l = new FakeLink();
      links.push(l);
      return l;
    },
    relayUrl: () => "ws://relay",
    getToken: () => "tok",
    refreshToken: async () => ({ ok: true, token: "tok2" }),
    tokenExpiry: () => null,
    onMessage: (m) => messages.push(m),
    onReady,
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return { cancel: () => {} };
    },
    ...overrides,
  });
  return { conn, links, timers, messages, onReady };
}

describe("DaemonRelayConnection", () => {
  it("authenticates with the stored token, answers pings and forwards messages once ready", async () => {
    const { conn, links, messages, onReady } = setup();
    conn.start();
    await vi.waitFor(() => expect(links).toHaveLength(1));
    const link = links[0] as FakeLink;
    expect(link.sent).toEqual([{ type: "cli_auth", token: "tok" }]);
    expect(conn.send({ type: "cli_pong" })).toBe(false);
    link.deliver({ type: "relay_auth_ok" });
    expect(onReady).toHaveBeenCalledOnce();
    expect(conn.ready).toBe(true);
    link.deliver({ type: "relay_ping" });
    expect(link.sent.at(-1)).toEqual({ type: "cli_pong" });
    link.deliver({ type: "relay_close_session", sessionId: "x" });
    link.deliver({ type: "not_a_message" });
    expect(messages).toEqual([{ type: "relay_close_session", sessionId: "x" }]);
  });

  it("renews an expiring token before connecting", async () => {
    const refreshToken = vi.fn(async () => ({ ok: true as const, token: "fresh" }));
    const { conn, links } = setup({ tokenExpiry: () => 0, refreshToken });
    conn.start();
    await vi.waitFor(() => expect(links).toHaveLength(1));
    expect(links[0]?.sent[0]).toEqual({ type: "cli_auth", token: "fresh" });
  });

  it("backs off and retries when logged out or when the socket closes", async () => {
    let token: string | null = null;
    const { conn, links, timers } = setup({ getToken: () => token });
    conn.start();
    await vi.waitFor(() => expect(timers).toHaveLength(1));
    expect(links).toHaveLength(0);
    token = "tok";
    timers.shift()?.fn();
    await vi.waitFor(() => expect(links).toHaveLength(1));
    links[0]?.deliver({ type: "relay_auth_ok" });
    links[0]?.close();
    expect(conn.ready).toBe(false);
    expect(timers).toHaveLength(1);
    expect(timers[0]?.ms).toBe(1000);
    conn.stop();
  });

  it("closes and renews on auth failure", async () => {
    const refreshToken = vi.fn(async () => ({ ok: false as const, reason: "rejected" }));
    const { conn, links, timers } = setup({ refreshToken });
    conn.start();
    await vi.waitFor(() => expect(links).toHaveLength(1));
    links[0]?.deliver({ type: "relay_auth_fail", reason: "expired" });
    await vi.waitFor(() => expect(links[0]?.open).toBe(false));
    expect(refreshToken).toHaveBeenCalledOnce();
    expect(timers.length).toBeGreaterThan(0);
    conn.stop();
  });
});
