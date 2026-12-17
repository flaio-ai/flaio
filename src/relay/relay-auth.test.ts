import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

// The config path is resolved from os.homedir() at import time, so each test
// points HOME at a temp dir and imports fresh copies of the modules. A fresh
// import also stands in for "another Flaio process" with its own memory.
let home: string;
let settingsFile: string;

function jwt(expiresInSeconds: number): string {
  const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) + expiresInSeconds;
  return `${part({ alg: "HS256" })}.${part({ sub: "u1", exp })}.sig`;
}

function writeTokens(authToken: string | undefined, refreshToken: string | undefined) {
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify({ relay: { authToken, refreshToken } }));
}

function diskTokens() {
  return JSON.parse(fs.readFileSync(settingsFile, "utf-8")).relay as {
    authToken?: string;
    refreshToken?: string;
  };
}

async function freshProcess() {
  vi.resetModules();
  const auth = await import("./relay-auth.js");
  const { settingsStore } = await import("../store/settings-store.js");
  return { auth, settingsStore };
}

function tokenServer(handler: (refreshToken: string) => { status: number; body?: unknown }) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: { body: string }) => {
      const sent = JSON.parse(init.body).refresh_token as string;
      calls.push(sent);
      const { status, body } = handler(sent);
      return new Response(JSON.stringify(body ?? {}), { status });
    }),
  );
  return calls;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-auth-test-"));
  settingsFile = path.join(home, ".config", "flaio", "settings.json");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("refreshAuthTokenDetailed", () => {
  it("stores the rotated pair", async () => {
    writeTokens(jwt(-10), "r1");
    const fresh = jwt(3600);
    const calls = tokenServer(() => ({ status: 200, body: { token: fresh, refreshToken: "r2" } }));
    const { auth } = await freshProcess();

    expect(await auth.refreshAuthTokenDetailed()).toEqual({ ok: true, token: fresh });
    expect(calls).toEqual(["r1"]);
    expect(diskTokens()).toMatchObject({ authToken: fresh, refreshToken: "r2" });
  });

  it("opts into rotation and stores the new refresh token on every refresh", async () => {
    writeTokens(jwt(-10), "r1");
    const headers: unknown[] = [];
    const issued = ["r2", "r3"];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: { headers: unknown; body: string }) => {
        headers.push(init.headers);
        return new Response(JSON.stringify({ token: jwt(-10), refreshToken: issued.shift() }), { status: 200 });
      }),
    );
    const { auth } = await freshProcess();

    await auth.refreshAuthTokenDetailed();
    expect(diskTokens().refreshToken).toBe("r2");
    await auth.refreshAuthTokenDetailed();
    expect(diskTokens().refreshToken).toBe("r3");
    expect(headers).toEqual([expect.objectContaining({ "X-Flaio-Client": "2" }), expect.objectContaining({ "X-Flaio-Client": "2" })]);
  });

  it("uses the pair another process stored instead of spending its own stale refresh token", async () => {
    writeTokens(jwt(-10), "r1");
    const { auth } = await freshProcess(); // read r1 into memory
    const fresh = jwt(3600);
    writeTokens(fresh, "r2"); // another process refreshed
    const calls = tokenServer(() => ({ status: 401 }));

    expect(await auth.refreshAuthTokenDetailed()).toEqual({ ok: true, token: fresh });
    expect(calls).toEqual([]);
    expect(diskTokens().refreshToken).toBe("r2");
  });

  it("refreshes with the refresh token on disk when the stored access token has expired too", async () => {
    writeTokens(jwt(-10), "r1");
    const { auth } = await freshProcess();
    writeTokens(jwt(-5), "r2");
    const fresh = jwt(3600);
    const calls = tokenServer(() => ({ status: 200, body: { token: fresh, refreshToken: "r3" } }));

    expect(await auth.refreshAuthTokenDetailed()).toEqual({ ok: true, token: fresh });
    expect(calls).toEqual(["r2"]);
  });

  it("shares one request between concurrent callers", async () => {
    writeTokens(jwt(-10), "r1");
    const fresh = jwt(3600);
    const calls = tokenServer(() => ({ status: 200, body: { token: fresh, refreshToken: "r2" } }));
    const { auth } = await freshProcess();

    const results = await Promise.all([
      auth.refreshAuthTokenDetailed(),
      auth.refreshAuthTokenDetailed(),
      auth.refreshAuthToken(),
    ]);
    expect(calls).toEqual(["r1"]);
    expect(results[2]).toBe(fresh);
  });

  it("reports a refused refresh token, stops asking, and recovers after a new login", async () => {
    writeTokens(jwt(-10), "r1");
    const fresh = jwt(3600);
    const calls = tokenServer((sent) =>
      sent === "r1" ? { status: 401 } : { status: 200, body: { token: fresh, refreshToken: "r9" } },
    );
    const { auth } = await freshProcess();

    expect(await auth.refreshAuthTokenDetailed()).toEqual({ ok: false, reason: "rejected" });
    expect(await auth.refreshAuthTokenDetailed()).toEqual({ ok: false, reason: "rejected" });
    expect(calls).toEqual(["r1"]);
    expect(diskTokens().refreshToken).toBe("r1"); // nothing wiped

    writeTokens(jwt(-1), "r8"); // `flaio login` elsewhere, token already old
    expect(await auth.refreshAuthTokenDetailed()).toEqual({ ok: true, token: fresh });
    expect(calls).toEqual(["r1", "r8"]);
  });

  it("reports an unreachable server as retryable and keeps the tokens", async () => {
    writeTokens(jwt(-10), "r1");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    const { auth } = await freshProcess();

    expect(await auth.refreshAuthTokenDetailed()).toEqual({ ok: false, reason: "network" });
    expect(diskTokens().refreshToken).toBe("r1");
  });

  it("releases the lock, and is not blocked for long by a stale one", async () => {
    writeTokens(jwt(-10), "r1");
    const lock = path.join(home, ".config", "flaio", "auth-refresh.lock");
    fs.mkdirSync(lock, { recursive: true });
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    tokenServer(() => ({ status: 200, body: { token: jwt(3600), refreshToken: "r2" } }));
    const { auth } = await freshProcess();

    expect((await auth.refreshAuthTokenDetailed()).ok).toBe(true);
    expect(fs.existsSync(lock)).toBe(false);
  });
});

describe("settings saves from a process with stale tokens", () => {
  it("keep the tokens on disk and adopt them", async () => {
    writeTokens("a1", "r1");
    const { settingsStore } = await freshProcess();
    writeTokens("a2", "r2"); // another process refreshed

    settingsStore.getState().updateUi({ sidebarWidth: 40 });
    settingsStore.getState().updateRelay({ autoConnect: false });
    settingsStore.getState().update({ worktree: settingsStore.getState().config.worktree });

    expect(diskTokens()).toMatchObject({ authToken: "a2", refreshToken: "r2", autoConnect: false });
    expect(settingsStore.getState().config.relay.refreshToken).toBe("r2");
  });

  it("do not bring back tokens after a logout elsewhere", async () => {
    writeTokens("a1", "r1");
    const { settingsStore } = await freshProcess();
    writeTokens(undefined, undefined);

    settingsStore.getState().updateUi({ sidebarWidth: 40 });

    expect(diskTokens().authToken).toBeUndefined();
    expect(diskTokens().refreshToken).toBeUndefined();
  });

  it("logout clears the tokens at once and revokes the session on the server", async () => {
    writeTokens("a1", "r1");
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { body: string }) => {
      sent.push(JSON.parse(init.body));
      return new Response("{}", { status: 200 });
    }));
    const { auth } = await freshProcess();

    const done = auth.logout();
    expect(diskTokens().authToken).toBeUndefined();
    expect(diskTokens().refreshToken).toBeUndefined();
    await done;
    expect(sent).toEqual([{ grant_type: "revoke", refresh_token: "r1" }]);
  });

  it("logout works offline", async () => {
    writeTokens("a1", "r1");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    const { auth } = await freshProcess();

    await expect(auth.logout()).resolves.toBeUndefined();
    expect(diskTokens().refreshToken).toBeUndefined();
  });
});

describe("login", () => {
  it("stores the tokens from the code exchange, never reading them from the callback URL", async () => {
    const opened: string[] = [];
    vi.doMock("node:child_process", async (importOriginal) => ({
      ...(await importOriginal<typeof import("node:child_process")>()),
      execFile: (_cmd: string, args: string[]) => {
        opened.push(args.at(-1) ?? "");
      },
    }));
    const access = jwt(3600);
    const exchanged: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: { body: string }) => {
        exchanged.push({ url, body: JSON.parse(init.body) });
        return new Response(JSON.stringify({ token: access, refreshToken: "r-new" }), { status: 200 });
      }),
    );
    const { auth } = await freshProcess();

    const result = auth.login({ quiet: true });
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    const page = new URL(opened[0] ?? "");
    const port = page.searchParams.get("port");
    const state = page.searchParams.get("state") ?? "";
    await new Promise<void>((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}/callback?code=c1&state=${state}&token=EVIL&refresh=EVIL`, (res) => {
        res.resume();
        res.on("end", () => resolve());
      }).on("error", reject);
    });

    expect(await result).toEqual({ success: true });
    expect(exchanged).toEqual([{ url: "https://flaio.ai/api/auth/cli-exchange", body: { code: "c1", verifier: expect.any(String) } }]);
    expect(diskTokens()).toMatchObject({ authToken: access, refreshToken: "r-new" });
    vi.doUnmock("node:child_process");
  });

  it("refuses to start when the token URL has no /cli-token endpoint, sending nothing", async () => {
    vi.stubEnv("FLAIO_TOKEN_URL", "https://example.test/token");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const { auth } = await freshProcess();
    expect(await auth.login({ quiet: true })).toEqual({ success: false, error: "The token URL must end in /cli-token." });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
