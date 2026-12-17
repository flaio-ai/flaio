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
