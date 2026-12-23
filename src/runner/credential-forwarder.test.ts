import http from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import * as Sentry from "@sentry/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sentryOptions } from "../analytics/sentry.js";
import { openProviderAccess } from "./agent-env.js";
import { startCredentialForwarder, upstreamUrl } from "./credential-forwarder.js";

const SECRET = "sk-real-credential-1";
const PLACEHOLDER = "flaio-forwarded";

interface Seen {
  method?: string;
  url?: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

async function fakeUpstream(answer: (req: http.IncomingMessage, res: http.ServerResponse) => void = (_req, res) => res.end("ok")) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      answer(req, res);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => {
    server.close();
    server.closeAllConnections();
  });
  return { seen, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function forwarderTo(origin: string, idleTimeoutMs?: number) {
  const forwarder = await startCredentialForwarder({ baseUrl: `${origin}/anthropic/v1`, authHeaders: { "x-api-key": SECRET } }, idleTimeoutMs);
  cleanups.push(forwarder.close);
  return forwarder;
}

function rawRequest(url: string, options: http.RequestOptions, body: string[] = []): Promise<{ status?: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { agent: false, ...options }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: text }));
      res.on("error", reject);
    });
    req.on("error", reject);
    body.forEach((chunk) => req.write(chunk));
    req.end();
  });
}

describe("credential forwarder", () => {
  it.each([
    { provider: "anthropic", env: "FLAIO_ANTHROPIC_BASE_URL", header: "x-api-key", value: SECRET, other: "authorization" },
    { provider: "openrouter", env: "FLAIO_OPENROUTER_BASE_URL", header: "authorization", value: `Bearer ${SECRET}`, other: "x-api-key" },
    { provider: "openai", env: "FLAIO_OPENAI_BASE_URL", header: "authorization", value: `Bearer ${SECRET}`, other: "x-api-key" },
  ] as const)("$provider: sends the real credential in place of the placeholder", async ({ provider, env, header, value, other }) => {
    const upstream = await fakeUpstream();
    const access = await openProviderAccess({ provider, providerApiKey: SECRET }, { [env]: `${upstream.origin}/base/v1/` });
    cleanups.push(access.close);
    await fetch(`${access.env[env]}/messages?beta=true`, {
      method: "POST",
      headers: { "x-api-key": PLACEHOLDER, authorization: `Bearer ${PLACEHOLDER}`, "anthropic-version": "2023-06-01" },
      body: '{"a":1}',
    });
    const [request] = upstream.seen;
    expect(request).toMatchObject({ method: "POST", url: "/base/v1/messages?beta=true", body: '{"a":1}' });
    expect(request.headers[header]).toBe(value);
    expect(request.headers[other]).toBeUndefined();
    expect(request.headers["anthropic-version"]).toBe("2023-06-01");
    expect(request.headers.host).toBe(new URL(upstream.origin).host);
    expect(JSON.stringify(request)).not.toContain(PLACEHOLDER);
  });

  it("passes the upstream's status, headers and body back", async () => {
    const upstream = await fakeUpstream((_req, res) => {
      res.writeHead(429, { "retry-after": "7", "content-type": "application/json" });
      res.end('{"error":"slow down"}');
    });
    const { url } = await forwarderTo(upstream.origin);
    const res = await fetch(`${url}/messages`, { method: "POST", body: "{}" });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("7");
    expect(await res.text()).toBe('{"error":"slow down"}');
  });

  it("answers 404 outside the nonce, for paths that climb out, and for WebSocket attempts; nothing reaches the upstream", async () => {
    const upstream = await fakeUpstream();
    const { url } = await forwarderTo(upstream.origin);
    const { origin, pathname } = new URL(url);
    const targets = ["/", "/messages", `/${"0".repeat(64)}/messages`, pathname, `${pathname}x/messages`, `${pathname}/../messages`, `${pathname}/%2e%2e/%2E%2e/admin`, `${upstream.origin}${pathname}/messages`];
    const answers = await Promise.all(targets.map((path) => rawRequest(origin, { path })));
    expect(answers.map((a) => a.status)).toEqual(targets.map(() => 404));
    const socket = await rawRequest(origin, { path: `${pathname}/responses`, headers: { connection: "Upgrade", upgrade: "websocket" } });
    expect(socket.status).toBe(404);
    expect(upstream.seen).toEqual([]);
  });

  it.each(["..%2f..%2fadmin", "..%2F..%2Fadmin", "..%5c..%5Cadmin", "%252e%252e/admin", "messages?next=..%2fadmin"])(
    "answers 404 for %s: an upstream that decodes it could leave the base path",
    async (target) => {
      const upstream = await fakeUpstream();
      const { url } = await forwarderTo(upstream.origin);
      const { origin, pathname } = new URL(url);
      expect((await rawRequest(origin, { path: `${pathname}/${target}` })).status).toBe(404);
      expect(upstream.seen).toEqual([]);
    },
  );

  it("listens on the loopback address only", async () => {
    const createServer = vi.spyOn(http, "createServer");
    const forwarder = await forwarderTo("http://127.0.0.1:1");
    const server = createServer.mock.results.at(-1)?.value as http.Server;
    createServer.mockRestore();
    expect(server.address()).toMatchObject({ address: "127.0.0.1", family: "IPv4", port: Number(new URL(forwarder.url).port) });
  });

  it("answers 504 when the upstream stays silent, and drops the call", async () => {
    let upstreamClosed: Promise<unknown> = Promise.resolve();
    const upstream = await fakeUpstream((_req, res) => void (upstreamClosed = once(res, "close")));
    const { url } = await forwarderTo(upstream.origin, 200);
    const res = await fetch(`${url}/messages`, { method: "POST", body: "{}" });
    expect(res.status).toBe(504);
    expect(await res.text()).not.toContain(SECRET);
    await upstreamClosed;
  });

  it("does not cut an answer that takes longer than the idle timeout but keeps sending", async () => {
    const upstream = await fakeUpstream((_req, res) => {
      const chunks = Array.from({ length: 10 }, (_, i) => i);
      chunks.forEach((i) => setTimeout(() => (i === chunks.length - 1 ? res.end(`${i}`) : res.write(`${i}`)), i * 200));
    });
    const { url } = await forwarderTo(upstream.origin, 1000);
    expect(await (await fetch(`${url}/messages`)).text()).toBe("0123456789");
  });

  it("streams: a chunk arrives while the upstream is still answering", async () => {
    let finish = () => {};
    const upstream = await fakeUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: first\n\n");
      finish = () => res.end("data: last\n\n");
    });
    const { url } = await forwarderTo(upstream.origin);
    const res = await fetch(`${url}/messages`, { method: "POST", body: "{}" });
    const chunks = (res.body as ReadableStream<Uint8Array>)[Symbol.asyncIterator]();
    const next = async () => Buffer.from((await chunks.next()).value ?? []).toString();
    expect(await next()).toBe("data: first\n\n");
    finish();
    expect(await next()).toBe("data: last\n\n");
    expect((await chunks.next()).done).toBe(true);
  });

  it("drops hop-by-hop headers and keeps a chunked body framed, even on DELETE", async () => {
    const upstream = await fakeUpstream();
    const { url } = await forwarderTo(upstream.origin);
    await rawRequest(`${url}/files/1`, { method: "DELETE", headers: { "transfer-encoding": "chunked", connection: "close, x-local", "x-local": "1", te: "trailers", "x-kept": "1" } }, ["ab", "cd"]);
    expect(upstream.seen).toHaveLength(1);
    const [request] = upstream.seen;
    expect(request).toMatchObject({ method: "DELETE", url: "/anthropic/v1/files/1", body: "abcd" });
    expect(request.headers["x-kept"]).toBe("1");
    expect(request.headers["x-local"]).toBeUndefined();
    expect(request.headers.te).toBeUndefined();
  });

  it("answers 502 without the credential when the upstream is unreachable, and keeps serving", async () => {
    const upstream = await fakeUpstream();
    const closed = await forwarderTo("http://127.0.0.1:1");
    const res = await fetch(`${closed.url}/messages`, { method: "POST", body: "{}" });
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain(SECRET);
    expect((await fetch(`${closed.url}/messages`)).status).toBe(502);
    expect(upstream.seen).toEqual([]);
  });

  it("breaks the agent's connection when the upstream breaks mid-answer", async () => {
    const upstream = await fakeUpstream((_req, res) => {
      res.writeHead(200);
      res.write("partial", () => res.destroy());
    });
    const { url } = await forwarderTo(upstream.origin);
    await expect(fetch(`${url}/messages`).then((res) => res.text())).rejects.toThrow();
  });

  it("aborts the upstream call when the agent goes away", async () => {
    let upstreamClosed: Promise<unknown> = Promise.resolve();
    const upstream = await fakeUpstream((_req, res) => {
      upstreamClosed = once(res, "close");
      res.write("partial");
    });
    const { url } = await forwarderTo(upstream.origin);
    const abort = new AbortController();
    await fetch(`${url}/messages`, { signal: abort.signal });
    abort.abort();
    await upstreamClosed;
  });

  it("stops with the job, open streams included", async () => {
    const upstream = await fakeUpstream((_req, res) => void res.write("partial"));
    const forwarder = await forwarderTo(upstream.origin);
    const res = await fetch(`${forwarder.url}/messages`);
    forwarder.close();
    await expect(res.text()).rejects.toThrow();
    await expect(fetch(`${forwarder.url}/messages`)).rejects.toThrow();
  });

  it("refuses a credential that is not a valid header value without repeating it", async () => {
    const started = startCredentialForwarder({ baseUrl: "https://provider.invalid", authHeaders: { "x-api-key": "sk\nreal" } });
    await expect(started).rejects.toThrow(expect.objectContaining({ message: expect.not.stringContaining("real") }));
  });

  it("never sends a request to a host other than the upstream's", () => {
    const base = new URL("https://provider.invalid/v1");
    expect(upstreamUrl(base, "n", "/n//evil.invalid/x")?.origin).toBe("https://provider.invalid");
    expect(upstreamUrl(base, "n", "/n/\\..\\..\\x")).toBeNull();
  });

  it("puts no trace header on the provider call and nothing of it in Sentry", async () => {
    // Joined at run time: Sentry quotes this file's own source lines in its stack frames.
    const body = ["private", "source"].join("-");
    const envelopes: string[] = [];
    Sentry.init({
      ...sentryOptions(),
      transport: (options) =>
        Sentry.createTransport(options, async (request) => {
          envelopes.push(Buffer.from(request.body as Uint8Array).toString("utf8"));
          return { statusCode: 200 };
        }),
    });
    const upstream = await fakeUpstream();
    await Sentry.startSpan({ name: "job", forceTransaction: true }, async () => {
      const { url } = await forwarderTo(upstream.origin);
      // The agent is another process: its own request carries no trace headers.
      await Sentry.suppressTracing(() => rawRequest(`${url}/messages`, { method: "POST" }, [body]));
    });
    Sentry.captureMessage("after the call");
    await Sentry.flush(2000);
    await Sentry.close(2000);
    const sent = envelopes.join("\n");
    expect(sent).toContain("after the call");
    expect(sent).not.toContain(SECRET);
    expect(sent).not.toContain(body);
    expect(sent).not.toContain(new URL(upstream.origin).port);
    expect(upstream.seen[0].headers.traceparent).toBeUndefined();
    expect(upstream.seen[0].headers["sentry-trace"]).toBeUndefined();
    expect(upstream.seen[0].headers.baggage).toBeUndefined();
  });
});
