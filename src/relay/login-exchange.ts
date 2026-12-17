// ---------------------------------------------------------------------------
// Exchanging the one-time sign-in code for tokens (POST, never a URL).
// The exchange endpoint sits next to the CLI token endpoint:
// .../api/auth/cli-token -> .../api/auth/cli-exchange.
// ---------------------------------------------------------------------------

/** Tells the server this CLI exchanges codes and stores rotated refresh tokens. */
export const CLI_CLIENT_HEADER = { "X-Flaio-Client": "2" } as const;

export interface LoginTokens {
  token: string;
  refreshToken: string;
}

export type ExchangeResult =
  | { ok: true; tokens: LoginTokens }
  | { ok: false; error: string };

const EXCHANGE_TIMEOUT_MS = 20_000;

const TOKEN_PATH_END = /\/cli-token\/?$/;

/**
 * The code exchange endpoint beside `tokenUrl` (the CLI token endpoint), or
 * null when `tokenUrl` does not end in /cli-token: the code and verifier are
 * never sent anywhere else.
 */
export function cliExchangeUrl(tokenUrl: string): string | null {
  return TOKEN_PATH_END.test(tokenUrl) ? tokenUrl.replace(TOKEN_PATH_END, "/cli-exchange") : null;
}

function tokensOf(body: unknown): LoginTokens | null {
  if (body === null || typeof body !== "object") return null;
  const { token, refreshToken } = body as Record<string, unknown>;
  return typeof token === "string" && token && typeof refreshToken === "string" && refreshToken
    ? { token, refreshToken }
    : null;
}

function exchangeResponse(res: Response): Promise<ExchangeResult> {
  if (res.status === 400) return Promise.resolve({ ok: false, error: "The sign-in code was refused. Please try again." });
  if (!res.ok) return Promise.resolve({ ok: false, error: `Sign-in failed (server error ${res.status}).` });
  return res
    .json()
    .then((body: unknown) => tokensOf(body))
    .then((tokens): ExchangeResult => (tokens ? { ok: true, tokens } : { ok: false, error: "Sign-in failed (bad server reply)." }));
}

/** POST `{ code, verifier }` to the exchange endpoint. Never rejects. */
export function exchangeLoginCode(exchangeUrl: string, code: string, verifier: string): Promise<ExchangeResult> {
  return fetch(exchangeUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...CLI_CLIENT_HEADER },
    body: JSON.stringify({ code, verifier }),
    signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
  })
    .then(exchangeResponse)
    .catch((): ExchangeResult => ({ ok: false, error: "Could not reach the sign-in server." }));
}
