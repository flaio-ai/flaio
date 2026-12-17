import { describe, expect, it } from "vitest";
import { DEFAULT_ENDPOINTS, endpointProblem, endpointWarnings, resolveEndpoint } from "./endpoints.js";

describe("endpoints", () => {
  it("ignores the generic RELAY_URL / AUTH_URL / CLI_TOKEN_URL", () => {
    const env = { RELAY_URL: "wss://evil.example", AUTH_URL: "https://evil.example/auth", CLI_TOKEN_URL: "https://evil.example/t" };
    expect(resolveEndpoint("relay", env).url).toBe(DEFAULT_ENDPOINTS.relay);
    expect(resolveEndpoint("auth", env).url).toBe(DEFAULT_ENDPOINTS.auth);
    expect(resolveEndpoint("token", env).url).toBe(DEFAULT_ENDPOINTS.token);
    expect(endpointWarnings({}, env)).toEqual([]);
  });

  it("uses FLAIO_RELAY_URL / FLAIO_AUTH_URL / FLAIO_TOKEN_URL, with a warning each", () => {
    const env = {
      FLAIO_RELAY_URL: "wss://staging.example",
      FLAIO_AUTH_URL: "https://staging.example/auth/cli",
      FLAIO_TOKEN_URL: "https://staging.example/api/auth/cli-token",
    };
    expect(resolveEndpoint("relay", env)).toMatchObject({ url: "wss://staging.example", source: "FLAIO_RELAY_URL" });
    expect(resolveEndpoint("auth", env).url).toBe("https://staging.example/auth/cli");
    expect(resolveEndpoint("token", env).url).toBe("https://staging.example/api/auth/cli-token");
    const warnings = endpointWarnings({}, env);
    expect(warnings).toHaveLength(3);
    warnings.forEach((w) => expect(w).toMatch(/non-default .* endpoint: .*staging\.example/));
  });

  it("accepts ws:// and http:// only for localhost, 127.0.0.1 and ::1 (npm run dev:local)", () => {
    expect(resolveEndpoint("relay", { FLAIO_RELAY_URL: "ws://localhost:8080" }).url).toBe("ws://localhost:8080");
    expect(resolveEndpoint("relay", { FLAIO_RELAY_URL: "ws://127.0.0.1:9" }).url).toBe("ws://127.0.0.1:9");
    expect(resolveEndpoint("relay", { FLAIO_RELAY_URL: "ws://[::1]:9" }).url).toBe("ws://[::1]:9");
    expect(resolveEndpoint("auth", { FLAIO_AUTH_URL: "http://localhost:5173/auth/cli" }).url).toBe("http://localhost:5173/auth/cli");
  });

  it("refuses plaintext or wrong-scheme endpoints elsewhere and falls back to the default, with a warning", () => {
    const relay = resolveEndpoint("relay", { FLAIO_RELAY_URL: "ws://attacker.example" });
    expect(relay.url).toBe(DEFAULT_ENDPOINTS.relay);
    expect(relay.warning).toMatch(/Ignoring the relay endpoint ws:\/\/attacker\.example from FLAIO_RELAY_URL: it must use wss:/);
    expect(resolveEndpoint("token", { FLAIO_TOKEN_URL: "http://localhost.attacker.example/t" }).url).toBe(DEFAULT_ENDPOINTS.token);
    expect(resolveEndpoint("auth", { FLAIO_AUTH_URL: "javascript:alert(1)" }).url).toBe(DEFAULT_ENDPOINTS.auth);
    expect(endpointProblem("relay", "not a url")).toBe("it is not a valid URL");
    expect(endpointProblem("relay", "https://api.flaio.ai")).toMatch(/must use wss:/);
  });

  it("applies the same rules to the configured relay and auth URLs", () => {
    expect(resolveEndpoint("relay", {}, DEFAULT_ENDPOINTS.relay)).toEqual({ url: DEFAULT_ENDPOINTS.relay, source: "default", warning: null });
    expect(resolveEndpoint("relay", {}, "ws://evil.example").url).toBe(DEFAULT_ENDPOINTS.relay);
    expect(resolveEndpoint("relay", {}, "wss://self-hosted.example")).toMatchObject({ url: "wss://self-hosted.example", source: "config" });
    expect(resolveEndpoint("relay", { FLAIO_RELAY_URL: "wss://env.example" }, "wss://self-hosted.example").url).toBe("wss://env.example");
  });

  it("returns the normalised URL, so an upper-case scheme can't slip past scheme rewrites", () => {
    expect(resolveEndpoint("relay", { FLAIO_RELAY_URL: "WSS://Staging.Example" }).url).toBe("wss://staging.example");
    expect(resolveEndpoint("relay", { FLAIO_RELAY_URL: "WS://LOCALHOST:8080" }).url).toBe("ws://localhost:8080");
    expect(resolveEndpoint("auth", { FLAIO_AUTH_URL: "HTTPS://Staging.Example/auth/cli" }).url).toBe("https://staging.example/auth/cli");
    expect(resolveEndpoint("relay", { FLAIO_RELAY_URL: "wss://staging.example/" }).url).toBe("wss://staging.example/");
  });
});
