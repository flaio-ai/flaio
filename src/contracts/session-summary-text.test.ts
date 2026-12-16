import { describe, expect, it } from "vitest";
import {
  SESSION_SUMMARY_TEXT_LIMITS,
  SESSION_SUMMARY_TEXT_MAX_CHARS,
  isSessionSummaryTextOrigin,
  parseGitHubPrUrl,
  sanitizeSessionSummaryText,
  sessionSummaryNoteId,
} from "./session-summary-text.js";

describe("sanitizeSessionSummaryText", () => {
  it("keeps up to five trimmed lines and drops list markers and blank lines", () => {
    const text = "- Added the parser\n\n* Wired the relay\n1. Tests pass\n  Opened PR  \nfifth\nsixth";
    expect(sanitizeSessionSummaryText(text)).toBe("Added the parser\nWired the relay\nTests pass\nOpened PR\nfifth");
  });

  it("strips control characters and normalises CRLF and tabs", () => {
    expect(sanitizeSessionSummaryText("a\x1b[31mred\x07\r\nb\tc")).toBe("a[31mred\nb c");
  });

  it("caps long lines with an ellipsis", () => {
    const out = sanitizeSessionSummaryText("x".repeat(1000));
    expect(out).toHaveLength(SESSION_SUMMARY_TEXT_LIMITS.lineChars);
    expect(out?.endsWith("…")).toBe(true);
  });

  it("never exceeds the overall maximum", () => {
    const out = sanitizeSessionSummaryText(Array.from({ length: 20 }, () => "y".repeat(900)).join("\n"));
    expect(out!.length).toBeLessThanOrEqual(SESSION_SUMMARY_TEXT_MAX_CHARS);
  });

  it("returns null for non-strings and text with nothing usable", () => {
    expect(sanitizeSessionSummaryText(undefined)).toBeNull();
    expect(sanitizeSessionSummaryText(42)).toBeNull();
    expect(sanitizeSessionSummaryText("  \n\x00\n - ")).toBeNull();
  });
});

describe("parseGitHubPrUrl", () => {
  it("canonicalises a pull request url", () => {
    expect(parseGitHubPrUrl("https://github.com/acme/api/pull/42/?x=1")).toEqual({
      repoFullName: "acme/api",
      number: 42,
      url: "https://github.com/acme/api/pull/42",
    });
  });

  it("requires the session's repository when one is given (case-insensitive)", () => {
    expect(parseGitHubPrUrl("https://github.com/Acme/API/pull/7", "acme/api")?.number).toBe(7);
    expect(parseGitHubPrUrl("https://github.com/evil/api/pull/7", "acme/api")).toBeNull();
    expect(parseGitHubPrUrl("https://github.com/acme/api/pull/7", null)).toBeNull();
  });

  it("rejects other hosts, schemes, paths and malformed numbers", () => {
    for (const bad of [
      "http://github.com/acme/api/pull/1",
      "https://github.com.evil.io/acme/api/pull/1",
      "https://github.com/acme/api/issues/1",
      "https://github.com/acme/api/pull/0",
      "https://github.com/acme/api/pull/abc",
      "https://github.com/../api/pull/1",
      `https://github.com/acme/api/pull/1?${"a".repeat(400)}`,
      "javascript:alert(1)",
      null,
    ]) {
      expect(parseGitHubPrUrl(bad)).toBeNull();
    }
  });
});

describe("helpers", () => {
  it("recognises origins and builds stable note ids", () => {
    expect(isSessionSummaryTextOrigin("agent")).toBe(true);
    expect(isSessionSummaryTextOrigin("human")).toBe(false);
    expect(sessionSummaryNoteId("s1_100")).toBe("summary_s1_100");
  });
});
