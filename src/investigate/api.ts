import type { InvestigationRequest } from "../contracts/investigation.js";
import { tokenEndpoint } from "../relay/endpoints.js";
import { getAuthToken, hasUsableAccessToken, refreshAuthToken } from "../relay/relay-auth.js";

export class InvestigationApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "InvestigationApiError";
  }
}

export type InvestigationApi = <T>(request: InvestigationRequest) => Promise<T>;

export const investigationsUrl = (): string => new URL("/api/cli/investigations", tokenEndpoint()).href;

const UNAVAILABLE = "Investigations aren't available on this Flaio server yet.";
const SIGN_IN = "You're not signed in. Run `flaio login`.";
const TIMEOUT_MS = 90_000;

async function accessToken(): Promise<string> {
  const token = hasUsableAccessToken() ? getAuthToken() : await refreshAuthToken();
  if (!token) throw new InvestigationApiError("unauthenticated", SIGN_IN);
  return token;
}

function errorOf(status: number, body: unknown): InvestigationApiError {
  const error = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  if (typeof error?.code === "string" && typeof error.message === "string") {
    return new InvestigationApiError(error.code, error.message);
  }
  return new InvestigationApiError("not_available", status === 404 ? UNAVAILABLE : `The Flaio server answered ${status}.`);
}

export async function callInvestigations<T>(request: InvestigationRequest): Promise<T> {
  const token = await accessToken();
  const response = await fetch(investigationsUrl(), {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(request),
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch(() => {
    throw new InvestigationApiError("unreachable", "Couldn't reach the Flaio server.");
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok || body === null) throw errorOf(response.status, body);
  return body as T;
}
