// ---------------------------------------------------------------------------
// Which Flaio endpoints the CLI talks to: the relay (gets the access token on
// connect), the login page, and the token endpoint (gets the refresh token).
//
// Overrides come from FLAIO_RELAY_URL / FLAIO_AUTH_URL / FLAIO_TOKEN_URL, then
// from the user's config. The generic RELAY_URL / AUTH_URL / CLI_TOKEN_URL are
// ignored: they may be set for an unrelated project, or by a repository's
// direnv/devcontainer environment, and would send tokens elsewhere.
//
// A URL must be wss:// (relay) or https:// (login, token); ws:// and http://
// are accepted only for localhost / 127.0.0.1 / ::1. An unusable override is
// ignored for the default. Every endpoint that is not the default produces a
// warning the CLI shows (TUI status bar, `flaio status`, `flaio login`).
// ---------------------------------------------------------------------------

import { AUTH_URL, RELAY_URL } from "./relay-protocol.js";

export type EndpointKind = "relay" | "auth" | "token";

export const DEFAULT_ENDPOINTS: Readonly<Record<EndpointKind, string>> = {
  relay: RELAY_URL,
  auth: AUTH_URL,
  token: "https://flaio.ai/api/auth/cli-token",
};

export const ENDPOINT_ENV: Readonly<Record<EndpointKind, string>> = {
  relay: "FLAIO_RELAY_URL",
  auth: "FLAIO_AUTH_URL",
  token: "FLAIO_TOKEN_URL",
};

const SECURE_SCHEME: Readonly<Record<EndpointKind, string>> = { relay: "wss:", auth: "https:", token: "https:" };
const LOCAL_SCHEME: Readonly<Record<EndpointKind, string>> = { relay: "ws:", auth: "http:", token: "http:" };
const LOCAL_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

export interface ResolvedEndpoint {
  url: string;
  /** Where the URL came from: the env var's name, "config", or "default". */
  source: string;
  /** Shown to the user when the endpoint is not the default or an override was refused. */
  warning: string | null;
}

function toUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/**
 * The URL as WHATWG serialises it (lower-case scheme and host), without the
 * lone "/" path a bare origin gets, so callers that rewrite the scheme or
 * append a path (ticket-client) see one canonical form.
 */
export function normalizedUrl(value: string): string {
  const url = toUrl(value);
  if (url === null) return value;
  const bareOrigin = url.pathname === "/" && url.search === "" && url.hash === "" && !value.trim().endsWith("/");
  return bareOrigin ? `${url.protocol}//${url.host}` : url.href;
}

/** Why `value` can't be used for `kind`, or null when it can. */
export function endpointProblem(kind: EndpointKind, value: string): string | null {
  const url = toUrl(value);
  if (url === null) return "it is not a valid URL";
  if (url.protocol === SECURE_SCHEME[kind]) return null;
  if (url.protocol === LOCAL_SCHEME[kind] && LOCAL_HOSTS.has(url.hostname)) return null;
  return `it must use ${SECURE_SCHEME[kind]}// (${LOCAL_SCHEME[kind]}// only for localhost)`;
}

function candidateOf(kind: EndpointKind, env: NodeJS.ProcessEnv, configured: string | undefined): { value: string; source: string } {
  const fromEnv = env[ENDPOINT_ENV[kind]]?.trim();
  if (fromEnv) return { value: fromEnv, source: ENDPOINT_ENV[kind] };
  if (configured && configured !== DEFAULT_ENDPOINTS[kind]) return { value: configured, source: "config" };
  return { value: DEFAULT_ENDPOINTS[kind], source: "default" };
}

/** The endpoint to use for `kind`, from the env, the config value, or the default. */
export function resolveEndpoint(kind: EndpointKind, env: NodeJS.ProcessEnv, configured?: string): ResolvedEndpoint {
  const { value, source } = candidateOf(kind, env, configured);
  if (source === "default") return { url: value, source, warning: null };
  const problem = endpointProblem(kind, value);
  if (problem !== null) {
    return {
      url: DEFAULT_ENDPOINTS[kind],
      source: "default",
      warning: `Ignoring the ${kind} endpoint ${value} from ${source}: ${problem}. Using ${DEFAULT_ENDPOINTS[kind]}.`,
    };
  }
  const url = normalizedUrl(value);
  return { url, source, warning: `Flaio is using a non-default ${kind} endpoint: ${url} (from ${source}).` };
}

/** Configured relay values the endpoints read (the user's `relay` config section). */
export interface EndpointConfig {
  relayUrl?: string;
  authUrl?: string;
}

/** Warnings for every endpoint that is not the default, or whose override was refused. */
export function endpointWarnings(config: EndpointConfig, env: NodeJS.ProcessEnv): string[] {
  return [
    resolveEndpoint("relay", env, config.relayUrl),
    resolveEndpoint("auth", env, config.authUrl),
    resolveEndpoint("token", env),
  ].flatMap((e) => (e.warning === null ? [] : [e.warning]));
}

/** Relay WebSocket URL for this process (reads process.env). */
export function relayEndpoint(configuredRelayUrl: string | undefined): string {
  return resolveEndpoint("relay", process.env, configuredRelayUrl).url;
}

/** Login page URL for this process (reads process.env). */
export function authEndpoint(configuredAuthUrl: string | undefined): string {
  return resolveEndpoint("auth", process.env, configuredAuthUrl).url;
}

/** Token endpoint URL for this process (reads process.env). */
export function tokenEndpoint(): string {
  return resolveEndpoint("token", process.env).url;
}
