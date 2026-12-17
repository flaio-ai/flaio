import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runBrowserLogin, type LoginOutcome } from "./login-flow.js";
import { challengeFor, createLoginSecrets, readLoginCallback, statesMatch } from "./login-pkce.js";
import { cliExchangeUrl } from "./login-exchange.js";

const secrets = createLoginSecrets();
const EXCHANGE_URL = "https://auth.test/api/auth/cli-exchange";

/** GET a URL on the loopback server without going through the stubbed fetch. */
function browserGet(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      })
      .on("error", reject);
  });
}

function exchangeServer(reply: { status: number; body?: unknown }) {
  const calls: { url: string; headers: Record<string, string>; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: { headers: Record<string, string>; body: string }) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status });
    }),
  );
  return calls;
}

/** Start a login; resolves with the page URL it opened and the login's outcome. */
async function startLogin(timeoutMs = 10_000): Promise<{ page: URL; outcome: Promise<LoginOutcome> }> {
  const opened = Promise.withResolvers<string>();
  const outcome = runBrowserLogin({ authBaseUrl: "https://flaio.test/auth/cli", exchangeUrl: EXCHANGE_URL, openPage: opened.resolve, timeoutMs, secrets });
  return { page: new URL(await opened.promise), outcome };
}

function callbackUrl(page: URL, params: Record<string, string>): string {
  return `http://127.0.0.1:${page.searchParams.get("port")}/callback?${new URLSearchParams(params).toString()}`;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("login secrets", () => {
  it("are 32 random bytes in base64url, with challenge = base64url(sha256(verifier))", () => {
    const s = createLoginSecrets();
    expect(s.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(s.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(s.challenge).toBe(challengeFor(s.verifier));
    expect(challengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    expect(createLoginSecrets().state).not.toBe(s.state);
  });

  it("compare states exactly", () => {
    expect(statesMatch(secrets.state, secrets.state)).toBe(true);
    expect(statesMatch(`${secrets.state}x`, secrets.state)).toBe(false);
    expect(statesMatch(null, secrets.state)).toBe(false);
    expect(readLoginCallback(new URLSearchParams({ token: "t" }), secrets.state)).toEqual({ kind: "invalid", reason: "wrong_state" });
  });

  it("put the exchange endpoint beside the token endpoint", () => {
    expect(cliExchangeUrl("https://flaio.ai/api/auth/cli-token")).toBe("https://flaio.ai/api/auth/cli-exchange");
    expect(cliExchangeUrl("http://localhost:5002/api/auth/cli-token/")).toBe("http://localhost:5002/api/auth/cli-exchange");
    expect(cliExchangeUrl("https://example.test/token")).toBeNull();
    expect(cliExchangeUrl("https://flaio.ai/api/auth/cli-token?x=1")).toBeNull();
  });
});

describe("runBrowserLogin", () => {
  it("opens the page with port, state and challenge, and never puts the verifier in a URL", async () => {
    exchangeServer({ status: 200, body: { token: "T", refreshToken: "R" } });
    const { page, outcome } = await startLogin();
    expect(page.origin + page.pathname).toBe("https://flaio.test/auth/cli");
    expect(page.searchParams.get("state")).toBe(secrets.state);
    expect(page.searchParams.get("challenge")).toBe(secrets.challenge);
    expect(page.toString()).not.toContain(secrets.verifier);
    await browserGet(callbackUrl(page, { code: "C", state: secrets.state }));
    await outcome;
  });

  it("exchanges the code with the verifier by POST and returns the tokens", async () => {
    const calls = exchangeServer({ status: 200, body: { token: "T", refreshToken: "R" } });
    const { page, outcome } = await startLogin();
    const res = await browserGet(callbackUrl(page, { code: "C", state: secrets.state }));
    expect(res.status).toBe(200);
    expect(res.body).toContain("Flaio — Authenticated");
    expect(await outcome).toEqual({ ok: true, tokens: { token: "T", refreshToken: "R" } });
    expect(calls).toEqual([{ url: EXCHANGE_URL, headers: expect.objectContaining({ "X-Flaio-Client": "2" }), body: { code: "C", verifier: secrets.verifier } }]);
  });

  it("refuses a callback with the wrong or no state (login CSRF), and old token callbacks, and keeps waiting", async () => {
    const calls = exchangeServer({ status: 200, body: { token: "T", refreshToken: "R" } });
    const { page, outcome } = await startLogin();
    expect((await browserGet(callbackUrl(page, { code: "ATTACKER", state: "guess" }))).status).toBe(400);
    expect((await browserGet(callbackUrl(page, { token: "ATTACKER_TOKEN", refresh: "ATTACKER_REFRESH" }))).status).toBe(400);
    expect(calls).toEqual([]);
    await browserGet(callbackUrl(page, { code: "C", state: secrets.state }));
    expect(await outcome).toMatchObject({ ok: true });
    expect(calls.map((c) => c.body)).toEqual([{ code: "C", verifier: secrets.verifier }]);
  });

  it("reports a refused code and stops", async () => {
    exchangeServer({ status: 400, body: { error: "invalid_grant" } });
    const { page, outcome } = await startLogin();
    expect((await browserGet(callbackUrl(page, { code: "C", state: secrets.state }))).status).toBe(400);
    expect(await outcome).toEqual({ ok: false, error: "The sign-in code was refused. Please try again." });
  });

  it("stops when the user cancels in the browser", async () => {
    const calls = exchangeServer({ status: 200 });
    const { page, outcome } = await startLogin();
    await browserGet(callbackUrl(page, { error: "access_denied", state: secrets.state }));
    expect(await outcome).toEqual({ ok: false, error: "Sign-in was cancelled in the browser." });
    expect(calls).toEqual([]);
  });

  it("reports an unreachable exchange server", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    const { page, outcome } = await startLogin();
    await browserGet(callbackUrl(page, { code: "C", state: secrets.state }));
    expect(await outcome).toEqual({ ok: false, error: "Could not reach the sign-in server." });
  });

  it("times out", async () => {
    const { outcome } = await startLogin(20);
    expect(await outcome).toEqual({ ok: false, error: "Login timed out (5 minutes)" });
  });
});
