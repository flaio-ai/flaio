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
const SENSITIVE_WORD = String.raw`[\w.-]*(?:token|refresh|code|state|verifier|challenge|secret|password)[\w.-]*`;
/** `name=value` (query strings, form bodies, log lines). */
const SENSITIVE_PAIR = new RegExp(String.raw`\b(${SENSITIVE_WORD})=([^&\s#"'<>]*)`, "gi");
/** `"name": "value"` (JSON bodies quoted into messages). */
const SENSITIVE_JSON_FIELD = new RegExp(String.raw`"(${SENSITIVE_WORD})"\s*:\s*"(?:[^"\\]|\\.)*"`, "gi");
/** `name: value` (log lines, object dumps). */
const SENSITIVE_COLON_PAIR = new RegExp(String.raw`\b(${SENSITIVE_WORD})(\s*:\s*)(?!\[Filtered\])[^\s,;"'}\]]+`, "gi");
/** `Bearer <token>` / `Basic <credentials>`. */
const AUTH_SCHEME_VALUE = /\b(Bearer|Basic)\s+[\w.~+/=-]+/gi;
/** A JWT anywhere in a string. */
const JWT = /\beyJ[\w-]*\.[\w-]+\.[\w-]+/g;
const URL_QUERY = /((?:\b[a-z][a-z0-9+.-]*:\/\/|(?<![\w.~-])\/)[^\s?#"'<>]*)[?#][^\s"'<>]*/gi;
/** Attributes that hold a raw query string. */
const QUERY_FIELDS: ReadonlySet<string> = new Set(["url.query", "http.query", "query_string", "query"]);

/** `text` with URL query strings and fragments removed and sign-in values filtered in any common format. */
export function scrubText(text: string): string {
  return text
    .replace(URL_QUERY, "$1")
    .replace(SENSITIVE_JSON_FIELD, `"$1":"${FILTERED}"`)
    .replace(SENSITIVE_PAIR, `$1=${FILTERED}`)
    .replace(SENSITIVE_COLON_PAIR, `$1$2${FILTERED}`)
    .replace(AUTH_SCHEME_VALUE, `$1 ${FILTERED}`)
    .replace(JWT, FILTERED);
}

/** A field whose last name segment is a sign-in value (`refresh`, `authToken`, `oauth.state`, ...). */
export function isSensitiveName(key: string): boolean {
  const last = key.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).at(-1) ?? "";
  return SENSITIVE_NAMES.has(last) || last.endsWith("token");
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
