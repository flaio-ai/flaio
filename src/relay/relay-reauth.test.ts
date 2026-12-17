// ---------------------------------------------------------------------------
// Staying signed in: a real RelayClient against a fake relay (WebSocket) and a
// fake token endpoint. Covers what happens around sleep, outages and expiry.
// ---------------------------------------------------------------------------

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocketServer } from "ws";

const saved = { HOME: process.env.HOME, FLAIO_RELAY_URL: process.env.FLAIO_RELAY_URL };

let home: string;
let settingsFile: string;
let wss: WebSocketServer;
/** Every cli_auth the relay saw: the token and whether it was accepted. */
const auths: { token: string; ok: boolean }[] = [];
let openSockets = 0;
let closes = 0;
/** What the token endpoint does with a refresh request. */
let onRefresh: (refreshToken: string) => { status: number; body?: unknown } | "offline";
const refreshCalls: string[] = [];

type Mods = {
  RelayClient: typeof import("./relay-client.js").RelayClient;
  settingsStore: typeof import("../store/settings-store.js").settingsStore;
  relayStore: typeof import("./relay-store.js").relayStore;
};
let mods: Mods;
let client: InstanceType<Mods["RelayClient"]>;

function jwt(expiresInSeconds: number, id = Math.random().toString(36).slice(2)): string {
  const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) + expiresInSeconds;
  return `${part({ alg: "HS256" })}.${part({ sub: "u1", exp, id })}.sig`;
}

const expOf = (token: string) =>
  JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()).exp as number;

function writeTokens(authToken: string, refreshToken: string) {
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(
    settingsFile,
    JSON.stringify({ relay: { enabled: true, authToken, refreshToken } }),
  );
}

/** Poll for a condition; generous so a loaded machine does not fail a healthy run. */
async function until(check: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function startClient() {
  vi.resetModules();
  mods = {
    RelayClient: (await import("./relay-client.js")).RelayClient,
    settingsStore: (await import("../store/settings-store.js")).settingsStore,
    relayStore: (await import("./relay-store.js")).relayStore,
  };
  (mods.RelayClient as unknown as { WAKE_TICK_MS: number }).WAKE_TICK_MS = 40;
  client = new mods.RelayClient();
  return client;
}

beforeAll(async () => {
  const { WebSocketServer: Wss } = await import("ws");
  wss = new Wss({ port: 0, host: "127.0.0.1" });
  wss.on("connection", (ws) => {
    openSockets++;
    ws.on("close", () => {
      openSockets--;
      closes++;
    });
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw)) as { type: string; token?: string };
      if (msg.type !== "cli_auth" || !msg.token) return;
      const ok = expOf(msg.token) > Date.now() / 1000;
      auths.push({ token: msg.token, ok });
      ws.send(JSON.stringify(ok ? { type: "relay_auth_ok", uid: "u1" } : { type: "relay_auth_fail", reason: "Token expired" }));
    });
  });
  await new Promise((r) => wss.once("listening", r));
  process.env.FLAIO_RELAY_URL = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((r) => wss.close(r));
  process.env.HOME = saved.HOME;
  if (saved.FLAIO_RELAY_URL === undefined) delete process.env.FLAIO_RELAY_URL;
  else process.env.FLAIO_RELAY_URL = saved.FLAIO_RELAY_URL;
});

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-reauth-"));
  settingsFile = path.join(home, ".config", "flaio", "settings.json");
  process.env.HOME = home;
  auths.length = 0;
  refreshCalls.length = 0;
  closes = 0;
  onRefresh = () => ({ status: 200, body: { token: jwt(3600), refreshToken: "r1" } });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as { grant_type: string; refresh_token: string };
      if (body.grant_type !== "refresh_token") return new Response("{}", { status: 200 });
      refreshCalls.push(body.refresh_token);
      const answer = onRefresh(body.refresh_token);
      if (answer === "offline") throw new Error("offline");
      return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status });
    }),
  );
});

afterEach(async () => {
  await client?.stop();
  for (const ws of wss.clients) ws.terminate();
  await until(() => openSockets === 0); // so late close events do not leak into the next test
  vi.unstubAllGlobals();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("relay sign-in across sleep, outages and expiry", () => {
  it("renews an expired token before connecting, so the relay never refuses it", async () => {
    writeTokens(jwt(-600), "r1"); // the laptop was closed for a while
    await (await startClient()).start();
    await until(() => mods.relayStore.getState().connectionStatus === "connected");

    expect(refreshCalls).toEqual(["r1"]);
    expect(auths).toHaveLength(1);
    expect(auths[0]?.ok).toBe(true);
    expect(mods.relayStore.getState().needsLogin).toBe(false);
  });

  it("refreshes in the background without dropping the open connection", async () => {
    const nearlyExpired = jwt(120); // inside the 5-minute refresh window
    writeTokens(nearlyExpired, "r1");
    await (await startClient()).start();
    await until(() => refreshCalls.length === 1);
    await until(() => mods.settingsStore.getState().config.relay.authToken !== nearlyExpired);
    await new Promise((r) => setTimeout(r, 300));

    expect(closes).toBe(0);
    expect(auths).toHaveLength(1);
    expect(mods.relayStore.getState().connectionStatus).toBe("connected");
    expect(refreshCalls).toHaveLength(1); // and it does not spin
  });

  it("reconnects at once when the machine wakes up", async () => {
    writeTokens(jwt(3600), "r1");
    await (await startClient()).start();
    await until(() => mods.relayStore.getState().connectionStatus === "connected");

    // The clock jumps: the next tick sees a gap far beyond the tick interval.
    (client as unknown as { lastWakeTick: number }).lastWakeTick = Date.now() - 10 * 60_000;
    await until(() => auths.length === 2);
    await until(() => mods.relayStore.getState().connectionStatus === "connected");
    expect(closes).toBe(1);
  });

  it("keeps trying while offline and recovers by itself", async () => {
    writeTokens(jwt(-600), "r1");
    onRefresh = () => "offline";
    await (await startClient()).start();
    await until(() => refreshCalls.length >= 2);
    expect(auths).toHaveLength(0);
    expect(mods.relayStore.getState().needsLogin).toBe(false);

    onRefresh = () => ({ status: 200, body: { token: jwt(3600), refreshToken: "r1" } });
    await until(() => mods.relayStore.getState().connectionStatus === "connected", 20_000);
  });

  it("asks for a new sign-in once when the session is gone, and picks one up without a restart", async () => {
    writeTokens(jwt(-600), "r-dead");
    onRefresh = () => ({ status: 401 });
    const asked = vi.fn();
    const c = await startClient();
    c.onNeedsLogin = asked;
    await c.start();
    await until(() => mods.relayStore.getState().needsLogin);
    await new Promise((r) => setTimeout(r, 1500)); // a reconnect round goes by

    expect(asked).toHaveBeenCalledTimes(1);
    expect(refreshCalls).toEqual(["r-dead"]); // not asked again and again
    expect(auths).toHaveLength(0);

    writeTokens(jwt(3600), "r-new"); // `flaio login` in another terminal
    await until(() => mods.relayStore.getState().connectionStatus === "connected", 20_000);
    expect(mods.relayStore.getState().needsLogin).toBe(false);
  });
});
