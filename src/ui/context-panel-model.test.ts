import { describe, expect, it } from "vitest";
import type { ContextNote, SessionContextView } from "../memory/context-tracker.js";
import { toContextNote } from "../memory/context-tracker.js";
import { contextPanelLayout, contextReasonText, contextRowText, fitRows, sortLayered } from "./context-panel-model.js";

const note = (id: string, layer: ContextNote["layer"]): ContextNote => ({ id, layer, title: id, private: false });

describe("sortLayered", () => {
  it("puts the narrowest layer first and keeps order within a layer", () => {
    const notes = [note("o", "org"), note("r1", "repo"), note("t", "team"), note("r2", "repo")];
    expect(sortLayered(notes).map((n) => n.id)).toEqual(["r1", "r2", "t", "o"]);
    expect(notes[0]?.id).toBe("o");
  });

  it("returns an empty list for no notes", () => {
    expect(sortLayered([])).toEqual([]);
  });
});

describe("fitRows", () => {
  it("takes leading notes until the next one does not fit", () => {
    const rowsOf = (n: ContextNote) => (n.id === "two" ? 2 : 1);
    expect(fitRows([note("a", "repo"), note("two", "repo"), note("c", "repo")], 2, rowsOf).map((n) => n.id)).toEqual(["a"]);
    expect(fitRows([note("a", "repo"), note("two", "repo"), note("c", "repo")], 4, rowsOf).map((n) => n.id)).toEqual(["a", "two", "c"]);
  });

  it("fits nothing in zero or negative rows", () => {
    expect(fitRows([note("a", "repo")], 0, () => 1)).toEqual([]);
    expect(fitRows([note("a", "repo")], -2, () => 1)).toEqual([]);
  });
});

describe("contextPanelLayout", () => {
  const view: SessionContextView = {
    loaded: [note("org", "org"), note("repo", "repo")],
    found: [note("found", "team")],
    used: { repo: { how: "cited", at: 1, why: "it applies" }, found: { how: "searched", at: 2 } },
  };

  it("shows loaded notes first, a cited one with its reason taking two rows, then found ones", () => {
    const all = contextPanelLayout(view, 80, 30);
    expect(all.loaded.map((n) => n.id)).toEqual(["repo", "org"]);
    expect(all.found.map((n) => n.id)).toEqual(["found"]);
    expect(all.hidden).toBe(0);
    const tight = contextPanelLayout(view, 80, 13);
    expect(tight.loaded.map((n) => n.id)).toEqual(["repo", "org"]);
    expect(tight.found).toEqual([]);
    expect(tight.hidden).toBe(1);
  });

  it("is empty for a session with no context", () => {
    expect(contextPanelLayout(undefined, 80, 30)).toEqual({ loaded: [], found: [], hidden: 0, counts: { loaded: 0, used: 0 } });
    expect(contextReasonText(undefined, 80)).toBeNull();
  });
});

describe("note author and editor in the list", () => {
  const item = { id: "n1", title: "Deploys", body: "b", scope: "repo" as const, updatedAt: 1 };

  it("shows who wrote a note and who last edited it", () => {
    const row = contextRowText(toContextNote({ ...item, authorUid: "u1", authorName: "Ana", editedByUid: "u2", editedByName: "Sam" }), undefined, 120);
    expect(row).toContain("Deploys · by Ana, edited by Sam");
  });

  it("falls back to uids, and shows nothing for older relays", () => {
    expect(contextRowText(toContextNote({ ...item, authorUid: "u1" }), undefined, 120)).toContain("Deploys · by u1");
    expect(contextRowText(toContextNote(item), undefined, 120)).not.toContain(" · by");
  });

  it("keeps names display-safe", () => {
    const note = toContextNote({ ...item, authorName: "Eve\x1b]52;c;QQ==\x07\u202e" });
    expect(note.author).toBe("Eve");
  });
});
