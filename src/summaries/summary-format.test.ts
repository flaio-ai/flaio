import { describe, expect, it } from "vitest";
import { buildSummaryRequest, firstPrUrl, parseSummaryAnswer, summaryMarkers } from "./summary-format.js";

const NONCE = "ab12cd34";
const { begin, end } = summaryMarkers(NONCE);

describe("buildSummaryRequest", () => {
  it("is one line that names the markers in lower case only", () => {
    const req = buildSummaryRequest(NONCE);
    expect(req).not.toContain("\n");
    expect(req).toContain("flaio-summary-begin-ab12cd34");
    expect(req).not.toContain(begin);
    expect(req).not.toContain(end);
    expect(req).toMatch(/at most five short lines/);
  });
});

describe("parseSummaryAnswer", () => {
  it("takes the lines between the markers and pulls out the PR line", () => {
    const out = `noise\n${begin}\n- Added the parser\n- Wired the relay\nPR: https://github.com/acme/api/pull/42.\n${end}\ntrailing`;
    expect(parseSummaryAnswer(out, NONCE, "acme/api")).toEqual({
      ok: true,
      text: "Added the parser\nWired the relay",
      prUrl: "https://github.com/acme/api/pull/42",
    });
  });

  it("ignores the echoed request (lower-case markers) and uses the last answer", () => {
    const out = `${buildSummaryRequest(NONCE)}\n${begin}\nold\n${end}\n${begin}\nnew answer\n${end}`;
    expect(parseSummaryAnswer(out, NONCE)).toMatchObject({ ok: true, text: "new answer" });
  });

  it("strips ANSI and terminal decoration and caps at five lines", () => {
    const out = `\x1b[1m${begin}\x1b[0m\n│ one │\n⏺ two\nthree\nfour\nfive\nsix\n${end}`;
    expect(parseSummaryAnswer(out, NONCE)).toMatchObject({ ok: true, text: "one\ntwo\nthree\nfour\nfive" });
  });

  it("drops a PR of another repository or a non-PR url", () => {
    const other = `${begin}\ndid things\nPR: https://github.com/evil/api/pull/1\n${end}`;
    expect(parseSummaryAnswer(other, NONCE, "acme/api")).toMatchObject({ ok: true, prUrl: null });
    const notPr = `${begin}\ndid things\nPR: none\n${end}`;
    expect(parseSummaryAnswer(notPr, NONCE, "acme/api")).toMatchObject({ ok: true, text: "did things", prUrl: null });
  });

  it("fails without markers, without an end marker, or with an empty answer", () => {
    expect(parseSummaryAnswer("no markers here", NONCE)).toEqual({ ok: false, reason: "no_markers" });
    expect(parseSummaryAnswer(`${begin}\nhalf`, NONCE)).toEqual({ ok: false, reason: "incomplete" });
    expect(parseSummaryAnswer(`${begin}\n\n  \n${end}`, NONCE)).toEqual({ ok: false, reason: "empty" });
  });

  it("does not accept another nonce's markers", () => {
    const { begin: b2, end: e2 } = summaryMarkers("ffffffff");
    expect(parseSummaryAnswer(`${b2}\nx\n${e2}`, NONCE)).toEqual({ ok: false, reason: "no_markers" });
  });
});

describe("firstPrUrl", () => {
  it("takes the first PR line that is a pull request url of the repository", () => {
    const lines = ["did things", "PR: https://example.com/x", "**PR**: https://github.com/o/r/pull/7).", "PR: https://github.com/o/r/pull/8"];
    expect(firstPrUrl(lines, "o/r")).toBe("https://github.com/o/r/pull/7");
  });

  it("is null without PR lines, and for a PR of another repository", () => {
    expect(firstPrUrl([], undefined)).toBeNull();
    expect(firstPrUrl(["PR: https://github.com/a/b/pull/1"], "o/r")).toBeNull();
  });
});
