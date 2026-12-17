// ---------------------------------------------------------------------------
// Scrubbing of Sentry events and transactions before they leave the machine.
//
// Sign-in values (access and refresh tokens, one-time login codes, the login
// state and verifier) must never reach Sentry, wherever the SDK put them: a
// URL in the request, a breadcrumb, a span attribute or a message. Every URL
// loses its query string and fragment, query attributes are dropped, and any
// remaining `name=value` pair or field with a sensitive name is filtered.
// Pure: returns a new event.
// ---------------------------------------------------------------------------

export const FILTERED = "[Filtered]";

const SENSITIVE_NAMES: ReadonlySet<string> = new Set([
  "token",
  "refresh",
  "code",
  "state",
  "verifier",
  "challenge",
  "secret",
  "password",
  "authorization",
  "cookie",
]);
/** Key names spelled in any case or separator style: `apiKey`, `x-api-key`, `sessionKey`. */
const SENSITIVE_KEY_SUFFIXES: readonly string[] = ["apikey", "sessionkey", "accesskey", "privatekey"];
const SENSITIVE_STEMS = String.raw`token|refresh|code|state|verifier|challenge|secret|password|api[_-]?key|session[_-]?key|access[_-]?key|private[_-]?key`;
/** Does a field name contain a sign-in stem? Tested in the replace callbacks, so the patterns stay linear. */
const SENSITIVE_STEM = new RegExp(SENSITIVE_STEMS, "i");
/**
 * `name=value` (query strings, form bodies, log lines). The name starts only
 * where no name character precedes it, so a long run is tried once, never
 * from each of its positions (no cubic backtracking on adversarial input).
 */
const NAME_EQUALS_VALUE = /(?<![\w.-])([\w.-]+)=([^&\s#"'<>]*)/g;
/** `"name": "value"` (JSON bodies quoted into messages). */
const JSON_FIELD = /"([\w.-]+)"\s*:\s*"(?:[^"\\]|\\.)*"/g;
/**
 * `name: value` (log lines, object dumps, headers). The name has no `.`: in
 * `codex-driver.js:12:3` the file name is not a field.
 */
const NAME_COLON_VALUE = /(?<![\w-])([\w-]+)(\s*:\s*)([^\s,;"'}\]]+)/g;
/** A short all-digit value (`statusCode: 502`, `exitCode: 1`, a line number) is not a credential. */
const SHORT_NUMBER = /^\d{1,5}$/;
/** `Authorization: <scheme> <credentials>`: always filtered, whatever the credentials look like. */
const AUTHORIZATION_HEADER = /(?<![\w-])(authorization)(\s*[:=]\s*)(Basic|Token|Bearer)\s+[^\s,;"'}\]]+/gi;
/** `Bearer <token>`: whatever follows. */
const BEARER_VALUE = /\b(Bearer)\s+(?!\[Filtered\])[\w.~+/=-]+/gi;
/**
 * `Basic <credentials>`, `Token <token>`: only when what follows looks like a
 * credential (8+ characters with a digit or a symbol, or 20+), so "Basic
 * setup failed" stays.
 */
const AUTH_SCHEME_VALUE = /\b(Basic|Token)\s+(?!\[Filtered\])(?=[\w.~+/=-]*[\d.~+/=_-]|[\w.~+/=-]{20})[\w.~+/=-]{8,}/gi;
/** A JWT anywhere in a string. */
const JWT = /(?<![\w-])eyJ[\w-]*\.[\w-]+\.[\w-]+/g;
/** Google and Firebase credentials by their shape: refresh tokens (`AMf-vB…`, `1//…`) and OAuth access tokens (`ya29.…`). */
const GOOGLE_TOKEN = /(?:(?<![\w-])AMf-vB[\w-]{20,}|(?<![\w/])1\/\/[\w-]{20,}|(?<![\w.-])ya29\.[\w.-]{20,})/g;
/** GitHub (`ghp_`, `gho_`, `ghs_`, `ghu_`) and npm (`npm_`) tokens, Stripe secret and restricted keys. */
const PROVIDER_TOKEN = /(?<![\w-])(?:gh[opsu]_[A-Za-z0-9]{36,40}|npm_[A-Za-z0-9]{36,40}|(?:sk_live|sk_test|rk_live)_[A-Za-z0-9]{10,})(?![\w-])/g;
/** A long unlabelled run of token characters; filtered when it mixes upper case, lower case and digits (not a hex hash). */
const OPAQUE_CANDIDATE = /(?<![\w-])[\w-]{48,}(?![\w-])/g;
/** A URL up to its query or fragment. Starts are anchored (scheme at most 32 characters) so scanning stays linear. */
const URL_QUERY = /((?:(?<![\w.+:/-])[a-z][a-z0-9+.-]{0,31}:\/\/|(?<![\w.~/:-])\/)[^\s?#"'<>]*)[?#][^\s"'<>]*/gi;
/** Attributes that hold a raw query string. */
const QUERY_FIELDS: ReadonlySet<string> = new Set(["url.query", "http.query", "query_string", "query"]);

function filterPair(match: string, name: string): string {
  return SENSITIVE_STEM.test(name) ? `${name}=${FILTERED}` : match;
}

function filterJsonField(match: string, name: string): string {
  return SENSITIVE_STEM.test(name) ? `"${name}":"${FILTERED}"` : match;
}

function filterColonPair(match: string, name: string, colon: string, value: string): string {
  if (!SENSITIVE_STEM.test(name) || value.startsWith("[Filtered") || SHORT_NUMBER.test(value)) return match;
  return `${name}${colon}${FILTERED}`;
}

/** `text` with URL query strings and fragments removed and sign-in values filtered in any common format. */
export function scrubText(text: string): string {
  return text
    .replace(URL_QUERY, "$1")
    .replace(JSON_FIELD, filterJsonField)
    .replace(NAME_EQUALS_VALUE, filterPair)
    .replace(AUTHORIZATION_HEADER, `$1$2$3 ${FILTERED}`)
    .replace(BEARER_VALUE, `$1 ${FILTERED}`)
    .replace(AUTH_SCHEME_VALUE, `$1 ${FILTERED}`)
    .replace(NAME_COLON_VALUE, filterColonPair)
    .replace(JWT, FILTERED)
    .replace(GOOGLE_TOKEN, FILTERED)
    .replace(PROVIDER_TOKEN, FILTERED)
    .replace(OPAQUE_CANDIDATE, (run) => (looksOpaque(run) ? FILTERED : run));
}

/** Upper case, lower case and digits mixed: a random token, not a word, a path part or a hex hash. */
function looksOpaque(run: string): boolean {
  return /[A-Z]/.test(run) && /[a-z]/.test(run) && /\d/.test(run);
}

/** A field whose last name segment is a sign-in value (`refresh`, `authToken`, `oauth.state`, ...). */
export function isSensitiveName(key: string): boolean {
  const last = key.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).at(-1) ?? "";
  const joined = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return SENSITIVE_NAMES.has(last) || last.endsWith("token") || SENSITIVE_KEY_SUFFIXES.some((suffix) => joined.endsWith(suffix));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** A sensitive field's value: a string, or a streamed span attribute (`{ value, type }`). */
function filteredValue(value: unknown): unknown {
  if (typeof value === "string") return FILTERED;
  if (isPlainObject(value) && typeof value.value === "string") return { ...value, value: FILTERED };
  return scrubValue(value);
}

function scrubField(key: string, value: unknown): [string, unknown][] {
  if (QUERY_FIELDS.has(key.toLowerCase())) return [];
  return [[key, isSensitiveName(key) ? filteredValue(value) : scrubValue(value)]];
}

/** A deep copy of `value` with every string scrubbed; non-plain objects are kept as they are. */
export function scrubValue(value: unknown): unknown {
  if (typeof value === "string") return scrubText(value);
  if (Array.isArray(value)) return value.map(scrubValue);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, v]) => scrubField(key, v)));
}

/** The event, transaction, span or breadcrumb with sign-in values removed everywhere. */
export function scrubSentryEvent<T extends object>(event: T): T {
  return scrubValue(event) as T;
}
