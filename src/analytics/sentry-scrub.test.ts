import { describe, expect, it } from "vitest";
import { FILTERED, isSensitiveName, scrubSentryEvent, scrubText } from "./sentry-scrub.js";

describe("scrubText", () => {
  it("drops query strings and fragments from absolute URLs and paths", () => {
    expect(scrubText("GET http://127.0.0.1:5/callback?token=a&refresh=b")).toBe("GET http://127.0.0.1:5/callback");
    expect(scrubText("/callback?code=x&state=y")).toBe("/callback");
    expect(scrubText("https://flaio.ai/x#refresh=z")).toBe("https://flaio.ai/x");
  });

  it("filters sensitive name=value pairs anywhere in a string", () => {
    expect(scrubText("refresh_token=abc and state=s1 verifier=v")).toBe(
      `refresh_token=${FILTERED} and state=${FILTERED} verifier=${FILTERED}`,
    );
  });

  it("filters JSON fields, name: value pairs, bearer credentials and JWTs", () => {
    expect(scrubText('{"refresh_token":"R1","refreshToken": "R2","ok":"yes"}')).toBe(
      `{"refresh_token":"${FILTERED}","refreshToken":"${FILTERED}","ok":"yes"}`,
    );
    expect(scrubText("refresh: R3, token: T1 done")).toBe(`refresh: ${FILTERED}, token: ${FILTERED} done`);
    expect(scrubText("Authorization: Bearer abc.def-ghi")).toBe(`Authorization: Bearer ${FILTERED}`);
    expect(scrubText("got eyJhbGciOi.eyJzdWIi.c2ln back")).toBe(`got ${FILTERED} back`);
    expect(scrubText("Unexpected token: } in JSON")).toBe("Unexpected token: } in JSON");
  });

  it("keeps ordinary text", () => {
    expect(scrubText("Error: ENOENT /Users/u/project/a.ts")).toBe("Error: ENOENT /Users/u/project/a.ts");
  });
});

describe("isSensitiveName", () => {
  it("matches sign-in field names by their last segment", () => {
    expect(["refresh", "refreshToken", "authToken", "oauth.state", "code", "verifier"].every(isSensitiveName)).toBe(true);
    expect(["code.function", "status", "url.path", "heapUsedMB"].some(isSensitiveName)).toBe(false);
  });
});

describe("scrubSentryEvent", () => {
  it("scrubs request, breadcrumbs and span data without changing the input", () => {
    const event = {
      request: { url: "http://127.0.0.1:9/callback?refresh=R", query_string: "refresh=R" },
      breadcrumbs: [{ data: { url: "http://127.0.0.1:9/callback?refresh=R", refresh: "R" } }],
      spans: [{ data: { "url.query": "refresh=R", "url.full": "http://h/callback?refresh=R", "http.response.status_code": 200 } }],
    };
    const scrubbed = scrubSentryEvent(event);
    expect(JSON.stringify(scrubbed)).not.toContain("R\"");
    expect(scrubbed).toEqual({
      request: { url: "http://127.0.0.1:9/callback" },
      breadcrumbs: [{ data: { url: "http://127.0.0.1:9/callback", refresh: FILTERED } }],
      spans: [{ data: { "url.full": "http://h/callback", "http.response.status_code": 200 } }],
    });
    expect(event.request.query_string).toBe("refresh=R");
  });
});

describe("scrubText: no over-scrubbing", () => {
  it("keeps line and column numbers in stack frames", () => {
    const frame = "at run (/usr/lib/node_modules/flaio/dist/agents/drivers/codex-driver.js:12:3)";
    expect(scrubText(frame)).toBe(frame);
  });

  it("keeps short numeric codes", () => {
    expect(scrubText("request failed, statusCode: 502")).toBe("request failed, statusCode: 502");
    expect(scrubText("agent exited, exitCode: 1")).toBe("agent exited, exitCode: 1");
  });

  it("keeps the word Basic when no credential follows", () => {
    expect(scrubText("Basic setup failed")).toBe("Basic setup failed");
    expect(scrubText("Token refresh failed")).toBe("Token refresh failed");
  });

  it("still filters a long numeric code", () => {
    expect(scrubText("code: 4815162342")).toBe(`code: ${FILTERED}`);
  });
});

describe("scrubText: no under-scrubbing", () => {
  it("filters API and session keys in every spelling", () => {
    expect(scrubText("apiKey=sk-abc123 x-api-key: sk-def456 sessionKey: s3cr3t")).toBe(
      `apiKey=${FILTERED} x-api-key: ${FILTERED} sessionKey: ${FILTERED}`,
    );
    expect(scrubText('{"apiKey":"sk-1","api_key":"sk-2"}')).toBe(`{"apiKey":"${FILTERED}","api_key":"${FILTERED}"}`);
  });

  it("filters Authorization: Token and Basic credentials", () => {
    expect(scrubText("Authorization: Token 9f8e7d6c5b4a")).toBe(`Authorization: Token ${FILTERED}`);
    expect(scrubText("Authorization: Basic dXNlcjpwYXNzd29yZA==")).toBe(`Authorization: Basic ${FILTERED}`);
  });

  it("filters unlabelled Google refresh tokens, OAuth access tokens and JWTs by shape", () => {
    const refresh = `AMf-vB${"x9Yq_Z-".repeat(30)}`;
    expect(scrubText(`refreshing with ${refresh} failed`)).toBe(`refreshing with ${FILTERED} failed`);
    expect(scrubText(`token 1//0gAbC${"dEf12".repeat(8)} rejected`)).toBe(`token ${FILTERED} rejected`);
    expect(scrubText(`got ya29.a0Af${"Hk3_x".repeat(8)}`)).toBe(`got ${FILTERED}`);
    expect(scrubText("jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1In0.abc")).toBe(`jwt ${FILTERED}`);
  });

  it("filters a long opaque mixed-case token but keeps hex hashes", () => {
    const opaque = "Qm9vbXNoYWthbGFrYQ3xZ8pL2rT7vW1yB4nC6dE9fG0hJ5kM";
    expect(scrubText(`value ${opaque} end`)).toBe(`value ${FILTERED} end`);
    const sha = "a3f3787cb9549bb8c71b00733f500665f4a35277a3f3787cb9549bb8c71b0073";
    expect(scrubText(`commit ${sha}`)).toBe(`commit ${sha}`);
  });
});

describe("isSensitiveName: keys", () => {
  it("matches API and session key names", () => {
    expect(["apiKey", "x-api-key", "sessionKey", "OPENAI_API_KEY"].every(isSensitiveName)).toBe(true);
    expect(["monkey", "keyboard", "primaryKey"].some(isSensitiveName)).toBe(false);
  });
});

describe("scrubText: review follow-ups", () => {
  it("always filters the credentials after Authorization: Basic, Token or Bearer", () => {
    expect(scrubText("Authorization: Basic dXNlcjpwYXNz")).toBe("Authorization: Basic [Filtered]");
    expect(scrubText("authorization: Token abc")).toBe("authorization: Token [Filtered]");
    expect(scrubText('{"Authorization: Bearer t1"}')).not.toContain("t1");
  });

  it("filters GitHub, npm and Stripe tokens by shape", () => {
    const gh = `ghp_${"A1b2".repeat(9)}`;
    const npm = `npm_${"Zz9y".repeat(9)}`;
    expect(scrubText(`push failed with ${gh}`)).toBe("push failed with [Filtered]");
    expect(scrubText(`token in .npmrc: ${npm}`)).not.toContain(npm);
    expect(scrubText(`gho_${"a".repeat(36)} ghs_${"b".repeat(40)} ghu_${"c".repeat(38)}`)).toBe("[Filtered] [Filtered] [Filtered]");
    expect(scrubText("key sk_live_abcdEFGH1234 and sk_test_abcdEFGH1234 and rk_live_abcdEFGH1234")).toBe(
      "key [Filtered] and [Filtered] and [Filtered]",
    );
    expect(scrubText("ghp_short stays")).toBe("ghp_short stays");
  });

  it("stays fast on adversarial input (200 KB)", () => {
    const inputs = [
      "token----------".repeat(14_000),
      "a://".repeat(50_000),
      "eyJ-".repeat(50_000),
      "AMf-vB-".repeat(30_000),
      "/".repeat(200_000),
      "token ".repeat(35_000),
      `${"x".repeat(200_000)}`,
    ];
    const started = performance.now();
    inputs.forEach((input) => scrubText(input));
    expect(performance.now() - started).toBeLessThan(1_500);
  });
});
