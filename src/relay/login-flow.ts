// ---------------------------------------------------------------------------
// The browser sign-in, start to end:
// 1. listen on 127.0.0.1 and open the sign-in page with port, state and the
//    PKCE challenge;
// 2. wait for /callback with a one-time code and this login's exact state
//    (other requests are refused and the login keeps waiting);
// 3. exchange the code with the verifier by POST. Tokens never travel in a URL.
// The first valid callback ends the login; later ones are refused.
// ---------------------------------------------------------------------------

import http from "node:http";
import { once } from "node:events";
import { exchangeLoginCode, type LoginTokens } from "./login-exchange.js";
import { LOGIN_SUCCESS_PAGE, loginFailurePage } from "./login-pages.js";
import { createLoginSecrets, loginPageUrl, readLoginCallback, type LoginSecrets } from "./login-pkce.js";

export type LoginOutcome = { ok: true; tokens: LoginTokens } | { ok: false; error: string };

export interface BrowserLoginDeps {
  authBaseUrl: string;
  exchangeUrl: string;
  /** Show the sign-in page (open the browser, print the link). */
  openPage: (url: string) => void;
  timeoutMs?: number;
  /** Fixed values for tests; fresh random ones otherwise. */
  secrets?: LoginSecrets;
}

const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

function toCallbackUrl(rawUrl: string | undefined, port: number): URL | null {
  try {
    return new URL(rawUrl ?? "/", `http://127.0.0.1:${port}`);
  } catch {
    return null;
  }
}

function respond(res: http.ServerResponse, status: number, html: string): void {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  res.end(html);
}

function refuseLateCallback(_req: http.IncomingMessage, res: http.ServerResponse): void {
  respond(res, 409, loginFailurePage("This sign-in has already been used. Return to your terminal."));
}

async function listenLocal(server: http.Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind local server");
  return addr.port;
}

function awaitCallback(server: http.Server, port: number, secrets: LoginSecrets, deps: BrowserLoginDeps): Promise<LoginOutcome> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false, error: "Login timed out (5 minutes)" }), deps.timeoutMs ?? LOGIN_TIMEOUT_MS);
    const finish = (outcome: LoginOutcome): void => {
      clearTimeout(timer);
      resolve(outcome);
    };

    const onRequest = (req: http.IncomingMessage, res: http.ServerResponse): void => {
      const url = toCallbackUrl(req.url, port);
      if (!url || url.pathname !== "/callback") {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const callback = readLoginCallback(url.searchParams, secrets.state);
      if (callback.kind === "invalid") {
        respond(res, 400, loginFailurePage("This sign-in link is not for this terminal. Run `flaio login` again."));
        return;
      }
      server.removeListener("request", onRequest);
      server.on("request", refuseLateCallback);
      if (callback.kind === "denied") {
        respond(res, 200, loginFailurePage("Sign-in was cancelled. You can close this tab."));
        finish({ ok: false, error: "Sign-in was cancelled in the browser." });
        return;
      }
      void exchangeLoginCode(deps.exchangeUrl, callback.code, secrets.verifier).then((result) => {
        respond(res, result.ok ? 200 : 400, result.ok ? LOGIN_SUCCESS_PAGE : loginFailurePage(result.error));
        finish(result);
      });
    };

    server.on("request", onRequest);
    deps.openPage(loginPageUrl(deps.authBaseUrl, port, secrets));
  });
}

/** Run the browser sign-in. Never rejects. */
export function runBrowserLogin(deps: BrowserLoginDeps): Promise<LoginOutcome> {
  const secrets = deps.secrets ?? createLoginSecrets();
  const server = http.createServer();
  return listenLocal(server)
    .then((port) => awaitCallback(server, port, secrets, deps))
    .catch((err: unknown): LoginOutcome => ({ ok: false, error: err instanceof Error ? err.message : String(err) }))
    .finally(() => {
      server.close();
      server.closeIdleConnections();
    });
}
