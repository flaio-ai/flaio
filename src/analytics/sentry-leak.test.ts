// The leaks reporter's offline reproduction, as a test: the CLI's real Sentry
// options, a capture-only transport (nothing leaves the machine), the local
// sign-in callback server, then every serialized envelope is searched for the
// sign-in values.
import http from "node:http";
import { once } from "node:events";
import * as Sentry from "@sentry/node";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sentryOptions } from "./sentry.js";
import { exchangeLoginCode } from "../relay/login-exchange.js";

const SECRETS = {
  token: "ACCESSTOKENVALUE",
  refresh: "REFRESHTOKENVALUE",
  code: "ONETIMECODEVALUE",
  state: "STATEVALUE",
  verifier: "VERIFIERVALUE",
};

const envelopes: string[] = [];

function captureTransport(options: Parameters<typeof Sentry.createTransport>[0]) {
  return Sentry.createTransport(options, async (request) => {
    envelopes.push(typeof request.body === "string" ? request.body : Buffer.from(request.body).toString("utf8"));
    return { statusCode: 200 };
  });
}

async function hitCallback(): Promise<void> {
  const server = http.createServer((req, res) => {
    Sentry.addBreadcrumb({ category: "login", message: `callback ${req.url ?? ""}`, data: { url: `http://127.0.0.1${req.url ?? ""}` } });
    res.end("ok");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const query = new URLSearchParams(SECRETS).toString();
  await fetch(`http://127.0.0.1:${port}/callback?${query}`).then((r) => r.text());
  server.close();
}

beforeAll(() => {
  Sentry.init({ ...sentryOptions(), transport: captureTransport });
});

beforeEach(() => {
  envelopes.length = 0;
});

afterAll(async () => {
  await Sentry.close(2000);
});

describe("Sentry never receives sign-in values", () => {
  it("scrubs the callback URL from transactions, spans, breadcrumbs and errors", async () => {
    const query = new URLSearchParams(SECRETS).toString();

    await Sentry.startSpan({ name: "flaio login", op: "cli.login", forceTransaction: true }, async (span) => {
      span.setAttribute("url.full", `http://127.0.0.1:1/callback?${query}`);
      span.setAttribute("url.query", query);
      span.setAttribute("http.target", `/callback?${query}`);
      span.setAttribute("refresh", SECRETS.refresh);
      await hitCallback();
      Sentry.captureException(new Error(`login failed at /callback?${query} with refresh=${SECRETS.refresh}`), {
        extra: { refreshToken: SECRETS.refresh, request: { url: `https://flaio.ai/auth/cli?${query}`, query_string: query } },
      });
    });
    await Sentry.flush(2000);

    const sent = envelopes.join("\n");
    expect(sent).toContain("flaio login");
    expect(sent).toContain("login failed at /callback");
    Object.values(SECRETS).forEach((secret) => expect(sent).not.toContain(secret));
  });

  it("does not trace the local sign-in callback server", async () => {
    await hitCallback();
    Sentry.captureMessage("after login");
    await Sentry.flush(2000);

    const sent = envelopes.join("\n");
    expect(sent).toContain("after login");
    expect(sent).not.toMatch(/"sentry\.op":\{"value":"http\.server"/);
    Object.values(SECRETS).forEach((secret) => expect(sent).not.toContain(secret));
  });

  it("keeps the code exchange POST and its reply out of every event", async () => {
    const server = http.createServer((req, res) => {
      req.resume();
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ token: SECRETS.token, refreshToken: SECRETS.refresh }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    await Sentry.startSpan({ name: "flaio exchange", op: "cli.login", forceTransaction: true }, async () => {
      const result = await exchangeLoginCode(`http://127.0.0.1:${port}/api/auth/cli-exchange?state=${SECRETS.state}`, SECRETS.code, SECRETS.verifier);
      Sentry.addBreadcrumb({ category: "login", message: `exchange reply ${JSON.stringify(result)}` });
      Sentry.captureException(new Error(`exchange body ${JSON.stringify({ code: SECRETS.code, verifier: SECRETS.verifier })} reply ${JSON.stringify(result)}`));
    });
    server.close();
    await Sentry.flush(2000);

    const sent = envelopes.join("\n");
    expect(sent).toContain("flaio exchange");
    expect(sent).toContain("/api/auth/cli-exchange");
    Object.values(SECRETS).forEach((secret) => expect(sent).not.toContain(secret));
  });
});
