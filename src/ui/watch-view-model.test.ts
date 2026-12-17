import { describe, expect, it } from "vitest";
import type { WatchState } from "../relay/team/team-store.js";
import { stripAnsi } from "../strip-ansi.js";
import { transcriptLines, watchBodyLines, watchFooterLine, watchHeaderLine, wrapWords } from "./watch-view-model.js";

const watch = (patch: Partial<WatchState> = {}): WatchState => ({
  sessionId: "s",
  owner: "Ana",
  label: "api",
  observed: false,
  phase: "live",
  encrypted: false,
  dropped: 0,
  ...patch,
});

const span = (text: string) => [{ text, fg: undefined, bg: undefined, bold: false, italic: false, underline: false, inverse: false, dim: false, strikethrough: false }];

describe("wrapWords", () => {
  it("wraps by word and cuts words longer than the width", () => {
    expect(wrapWords("one two three", 7)).toEqual(["one two", "three"]);
    expect(wrapWords("abcdefghij x", 4)).toEqual(["abcd", "x"]);
  });

  it("returns no lines for empty text", () => {
    expect(wrapWords("", 10)).toEqual([]);
  });
});

describe("transcriptLines", () => {
  it("labels each event, caps its text at six lines and keeps the last lines that fit", () => {
    const long = Array.from({ length: 20 }, () => "word").join(" ");
    const lines = transcriptLines([{ role: "user", text: long, at: 1 }], 14, 100).map(stripAnsi);
    expect(lines[0]).toBe(" person");
    expect(lines).toHaveLength(8);
    expect(transcriptLines([{ role: "tool", toolName: "Bash", text: "ls", at: 1 }], 20, 2).map(stripAnsi)).toEqual([" ls", ""]);
  });

  it("is empty without events", () => {
    expect(transcriptLines([], 20, 5)).toEqual([]);
  });
});

describe("watchBodyLines", () => {
  it("shows the screen cut to the height", () => {
    const body = watchBodyLines({ watch: watch(), events: [], content: [span("a"), span("b"), span("c")], width: 20, height: 2 });
    expect(body.map((l) => stripAnsi(l).trim())).toEqual(["a", "b"]);
  });

  it("pads to the height and explains an empty screen while waiting for the key, after the end, or for a conversation", () => {
    const empty = { events: [], content: [], width: 40, height: 3 };
    expect(watchBodyLines({ ...empty, watch: watch({ phase: "waiting_key" }) }).map(stripAnsi)).toEqual([
      " This session is end-to-end encrypted. Waiting for the owner's Flaio to share the key…",
      "",
      "",
    ]);
    expect(stripAnsi(watchBodyLines({ ...empty, watch: watch({ phase: "ended" }) })[0] ?? "")).toBe(" The session ended, or you cannot watch it.");
    expect(stripAnsi(watchBodyLines({ ...empty, watch: watch({ observed: true }) })[0] ?? "")).toBe(" Waiting for the conversation…");
  });
});

describe("watch header and footer", () => {
  it("names the owner, the phase, encryption and skipped chunks", () => {
    expect(stripAnsi(watchHeaderLine(watch({ encrypted: true }), 60))).toMatch(/^ Read only Ana's session · api {2}e2e\s+● live $/);
    expect(stripAnsi(watchHeaderLine(watch({ owner: "you" }), 60))).toContain("your session");
    expect(stripAnsi(watchFooterLine(watch({ dropped: 2 }), 100))).toMatch(/2 chunks skipped $/);
  });

  it("leaves skipped chunks out when none were dropped", () => {
    expect(stripAnsi(watchFooterLine(watch(), 100))).not.toContain("skipped");
  });
});
