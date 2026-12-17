// ---------------------------------------------------------------------------
// The values of one browser sign-in: a random `state` that ties the callback
// to this login, and a PKCE `verifier` whose hash (`challenge`) the web page
// registers with the one-time code. The callback carries only the code and
// the state; the tokens come from exchanging the code with the verifier.
// ---------------------------------------------------------------------------

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export interface LoginSecrets {
  state: string;
  verifier: string;
  challenge: string;
}

export type LoginCallback =
  | { kind: "code"; code: string }
  | { kind: "denied" }
  | { kind: "invalid"; reason: "wrong_state" | "missing_code" };

const RANDOM_BYTES = 32;

/** base64url(sha256(verifier)). */
export function challengeFor(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

/** Fresh `state` and `verifier` (32 random bytes each, base64url) and the verifier's challenge. */
export function createLoginSecrets(): LoginSecrets {
  const verifier = randomBytes(RANDOM_BYTES).toString("base64url");
  return { state: randomBytes(RANDOM_BYTES).toString("base64url"), verifier, challenge: challengeFor(verifier) };
}

/** Constant-time comparison of the callback's state with the expected one. */
export function statesMatch(received: string | null, expected: string): boolean {
  if (received === null) return false;
  const a = Buffer.from(received, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The sign-in page for a CLI listening on `port`. */
export function loginPageUrl(authBaseUrl: string, port: number, secrets: LoginSecrets): string {
  const params = new URLSearchParams({ port: String(port), state: secrets.state, challenge: secrets.challenge });
  return `${authBaseUrl}?${params.toString()}`;
}

/** What a request to /callback says, checked against this login's state. */
export function readLoginCallback(params: URLSearchParams, expectedState: string): LoginCallback {
  if (!statesMatch(params.get("state"), expectedState)) return { kind: "invalid", reason: "wrong_state" };
  if (params.get("error")) return { kind: "denied" };
  const code = params.get("code");
  return code ? { kind: "code", code } : { kind: "invalid", reason: "missing_code" };
}
