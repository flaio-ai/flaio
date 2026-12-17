// The package is public: changesets become the public changelog, so a
// security change is described neutrally and never names the weakness.

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const CHANGESET_DIR = path.resolve(import.meta.dirname, "..", ".changeset");
const WEAKNESS_WORDS =
  /vulnerab|exploit|\bCVE-|GHSA|inject|bypass|leak|attack|\bRCE\b|\bXSS\b|squat|hijack|spoof|OSC ?52|escape sequence|token|unauthori[sz]ed|arbitrary code|privilege/i;

function changesets(): Array<{ file: string; body: string }> {
  return fs
    .readdirSync(CHANGESET_DIR)
    .filter((file) => file.endsWith(".md") && file !== "README.md")
    .map((file) => {
      const text = fs.readFileSync(path.join(CHANGESET_DIR, file), "utf-8");
      return { file, body: text.replace(/^---[\s\S]*?---/, "").trim() };
    });
}

describe("changesets", () => {
  it("security changesets say only \"Security hardening\"", () => {
    // A release consumes the changesets, so there may be none left to check.
    const security = changesets().filter(({ body }) => /security/i.test(body));
    security.forEach(({ file, body }) => expect(`${file}: ${body}`).toBe(`${file}: Security hardening.`));
  });

  it("no changeset names a weakness", () => {
    changesets().forEach(({ file, body }) => expect(`${file}: ${body}`).not.toMatch(WEAKNESS_WORDS));
  });
});
