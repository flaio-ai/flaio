// ---------------------------------------------------------------------------
// Loopback forwarder that holds the model credential (cloud runner only).
//
// The agent gets `http://127.0.0.1:<port>/<nonce>` as its provider base URL and
// a placeholder key. Requests under the nonce go to the real base URL with the
// credential added here, so it never leaves the runner process's memory except
// on the way to the provider.
// ---------------------------------------------------------------------------

import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { pipeline } from "node:stream";
import * as Sentry from "@sentry/node";

const LOOPBACK = "127.0.0.1";

/** Silence of the provider, not length of its answer: a model may think for minutes before it sends a byte. */
const UPSTREAM_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const IDLE_ERROR_CODE = "UPSTREAM_IDLE";

/** Encoded "/", "\" and "%": an upstream that decodes them again could read a path outside the base path. */
const ENCODED_SEPARATOR = /%(?:2f|5c|25)/i;

const HOP_BY_HOP_HEADERS: readonly string[] = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

/** Set by the forwarder itself, never copied from the agent's request. */
const REPLACED_HEADERS: readonly string[] = ["host", "authorization", "x-api-key", "content-length"];

export interface ForwarderUpstream {
  /** The provider's real base URL, path prefix included. */
  baseUrl: string;
  /** Headers that authenticate the call. */
  authHeaders: Record<string, string>;
}

export interface CredentialForwarder {
  /** Base URL for the agent: loopback address plus nonce. */
  url: string;
  /** Stop listening and drop every open connection, upstream ones included. */
  close(): void;
}

function toUrl(value: string): URL | null {
  return URL.canParse(value) ? new URL(value) : null;
}

function toUpstreamBase(baseUrl: string): URL {
  const url = toUrl(baseUrl);
  if (!url || !["http:", "https:"].includes(url.protocol)) {
    throw new Error("The model provider's base URL is not a valid http(s) URL");
  }
  return url;
}

function isSameText(given: string, expected: string): boolean {
  const [a, b] = [Buffer.from(given), Buffer.from(expected)];
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Upstream URL of a request target, or null when it is outside the nonce or could climb out of the base path. */
export function upstreamUrl(base: URL, nonce: string, target: string): URL | null {
  const prefix = `/${nonce}/`;
  if (!isSameText(target.slice(0, prefix.length), prefix) || ENCODED_SEPARATOR.test(target)) return null;
  const basePath = `${base.pathname.replace(/\/+$/, "")}/`;
  const url = toUrl(`${base.origin}${basePath}${target.slice(prefix.length)}`);
  return url?.pathname.startsWith(basePath) ? url : null;
}

function withoutHeaders(headers: http.IncomingHttpHeaders, dropped: readonly string[]): http.OutgoingHttpHeaders {
  const namedByConnection = (headers.connection ?? "").split(",").map((name) => name.trim().toLowerCase());
  const excluded = new Set([...HOP_BY_HOP_HEADERS, ...dropped, ...namedByConnection]);
  return Object.fromEntries(Object.entries(headers).filter(([name, value]) => value !== undefined && !excluded.has(name)));
}

/** The body is sent on framed the way it arrived, whatever the method. */
function bodyFraming(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  if (headers["transfer-encoding"]) return { "transfer-encoding": "chunked" };
  const length = headers["content-length"];
  return length === undefined ? {} : { "content-length": length };
}

function answerError(res: http.ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { type: "flaio_forwarder", message } }));
}

function answerUpstreamFailure(res: http.ServerResponse, err: NodeJS.ErrnoException): void {
  // Once an answer has begun, relayResponse's pipeline decides how it ends.
  if (res.headersSent || res.destroyed) return;
  if (err.code === IDLE_ERROR_CODE) return answerError(res, 504, "The model provider did not answer in time");
  answerError(res, 502, `The model provider could not be reached (${err.code ?? "unknown error"})`);
}

function relayResponse(upstreamRes: http.IncomingMessage, res: http.ServerResponse): void {
  res.writeHead(upstreamRes.statusCode ?? 502, withoutHeaders(upstreamRes.headers, []));
  res.flushHeaders();
  // A broken upstream stream destroys `res`, so the agent sees a dropped connection, not a short answer.
  pipeline(upstreamRes, res, () => {});
}

function openUpstreamRequest(url: URL, req: http.IncomingMessage, authHeaders: Record<string, string>): http.ClientRequest {
  const client = url.protocol === "https:" ? https : http;
  // Untraced: neither the credential nor tracing headers belong in telemetry or at the provider.
  return Sentry.suppressTracing(() =>
    client.request(url, {
      method: req.method,
      agent: false,
      headers: { ...withoutHeaders(req.headers, REPLACED_HEADERS), ...bodyFraming(req.headers), ...authHeaders },
    }),
  );
}

function forward(url: URL, authHeaders: Record<string, string>, idleTimeoutMs: number, req: http.IncomingMessage, res: http.ServerResponse): void {
  const upstreamReq = openUpstreamRequest(url, req, authHeaders);
  upstreamReq.setTimeout(idleTimeoutMs, () => upstreamReq.destroy(Object.assign(new Error("The upstream is silent"), { code: IDLE_ERROR_CODE })));
  upstreamReq.on("response", (upstreamRes) => relayResponse(upstreamRes, res));
  upstreamReq.on("error", (err) => answerUpstreamFailure(res, err));
  res.on("close", () => upstreamReq.destroy());
  req.pipe(upstreamReq);
}

function isWebSocketAttempt(req: http.IncomingMessage): boolean {
  return req.headers.upgrade?.toLowerCase() === "websocket";
}

function listenOnLoopback(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, LOOPBACK, () => {
      const address = server.address();
      if (address && typeof address === "object") resolve(address.port);
      else reject(new Error("The credential forwarder has no port"));
    });
  });
}

export async function startCredentialForwarder(upstream: ForwarderUpstream, idleTimeoutMs = UPSTREAM_IDLE_TIMEOUT_MS): Promise<CredentialForwarder> {
  const base = toUpstreamBase(upstream.baseUrl);
  Object.entries(upstream.authHeaders).forEach(([name, value]) => http.validateHeaderValue(name, value));
  const nonce = randomBytes(32).toString("hex");
  const server = http.createServer((req, res) => {
    const url = upstreamUrl(base, nonce, req.url ?? "");
    // A WebSocket attempt gets 404 too: the agent then uses plain requests, the only thing forwarded.
    if (!url || isWebSocketAttempt(req)) answerError(res, 404, "Not found");
    else forward(url, upstream.authHeaders, idleTimeoutMs, req, res);
  });
  const port = await listenOnLoopback(server);
  return {
    url: `http://${LOOPBACK}:${port}/${nonce}`,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
