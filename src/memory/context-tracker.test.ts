import { describe, expect, it } from "vitest";
import type { TeamMemoryItem } from "../contracts/supervisor.js";
import {
  CONTEXT_NOTES_MAX,
  CONTEXT_TITLE_MAX,
  contextCounts,
  createContextTracker,
  mergeNotes,
  recordUses,
  toContextNote,
} from "./context-tracker.js";

const note = (id: string, extra: Partial<TeamMemoryItem> = {}): TeamMemoryItem => ({
  id,
  title: `Note ${id}`,
  body: "body",
  scope: "repo",
  updatedAt: 1,
  ...extra,
});

describe("context tracker", () => {
  it("has nothing for a session it never heard of", () => {
    const tracker = createContextTracker(() => 5);
    expect(tracker.getState().sessions.s1).toBeUndefined();
    expect(contextCounts(undefined)).toEqual({ loaded: 0, used: 0 });
  });

  it("touch makes an empty entry (memory wired, nothing loaded) and keeps an existing one", () => {
    const tracker = createContextTracker(() => 5);
    tracker.getState().touch("s1");
    expect(contextCounts(tracker.getState().sessions.s1)).toEqual({ loaded: 0, used: 0 });
    tracker.getState().addLoaded("s1", [note("a")]);
    tracker.getState().touch("s1");
    expect(contextCounts(tracker.getState().sessions.s1)).toEqual({ loaded: 1, used: 0 });
  });

  it("adds deliveries to what was loaded, replacing a note's copy by id", () => {
    const tracker = createContextTracker(() => 5);
    tracker.getState().addLoaded("s1", [note("a"), note("b")]);
    tracker.getState().addLoaded("s1", [note("b", { title: "B renamed", layer: "product", kind: "gotcha" }), note("c")]);
    const view = tracker.getState().sessions.s1;
    expect(view?.loaded.map((n) => n.id)).toEqual(["a", "b", "c"]);
    expect(view?.loaded[1]).toEqual({ id: "b", title: "B renamed", layer: "product", kind: "gotcha", private: false });
  });

  it("counts a note once whether searched or cited; a citation outranks a search and keeps its reason", () => {
    const tracker = createContextTracker(() => 7);
    const s = tracker.getState();
    s.addLoaded("s1", [note("a"), note("b")]);
    s.recordUse("s1", ["a"], "search");
    s.recordUse("s1", ["a"], "cited", { why: "followed\nthe convention" });
    s.recordUse("s1", ["a"], "search");
    s.recordUse("s1", ["a"], "cited", { why: "second reason is ignored" });
    const view = tracker.getState().sessions.s1;
    expect(view?.used.a).toEqual({ how: "cited", at: 7, why: "followed the convention" });
    expect(contextCounts(view)).toEqual({ loaded: 2, used: 1 });
  });

  it("lists notes found by search that were not loaded, and moves them to loaded when delivered", () => {
    const tracker = createContextTracker(() => 7);
    const s = tracker.getState();
    s.addLoaded("s1", [note("a")]);
    s.recordUse("s1", ["a", "x"], "search", { items: [note("a"), note("x", { scope: "org" })] });
    expect(tracker.getState().sessions.s1?.found.map((n) => n.id)).toEqual(["x"]);
    s.addLoaded("s1", [note("x", { scope: "org" })]);
    expect(tracker.getState().sessions.s1?.found).toEqual([]);
    expect(contextCounts(tracker.getState().sessions.s1)).toEqual({ loaded: 2, used: 2 });
  });

  it("forgets a closed session, and everything on clear", () => {
    const tracker = createContextTracker();
    tracker.getState().addLoaded("s1", [note("a")]);
    tracker.getState().addLoaded("s2", [note("b")]);
    tracker.getState().clearSession("s1");
    expect(Object.keys(tracker.getState().sessions)).toEqual(["s2"]);
    tracker.getState().clearSession("unknown");
    tracker.getState().clear();
    expect(tracker.getState().sessions).toEqual({});
  });

  it("toggles and closes the detail view", () => {
    const tracker = createContextTracker();
    tracker.getState().toggleDetail();
    expect(tracker.getState().detailOpen).toBe(true);
    tracker.getState().closeDetail();
    expect(tracker.getState().detailOpen).toBe(false);
  });

  it("keeps note text display-safe and bounded", () => {
    expect(toContextNote(note("a", { title: "x\u001b[31m\nred" + "y".repeat(500) })).title).toHaveLength(CONTEXT_TITLE_MAX);
    expect(toContextNote(note("a", { title: "x\u001b[31m\nred" })).title).toBe("x [31m red");
    expect(toContextNote(note("a", { title: "  " })).title).toBe("(untitled)");
    expect(toContextNote(note("p", { scope: "team", visibility: "team" }))).toMatchObject({ layer: "team", private: true });
    const tracker = createContextTracker();
    tracker.getState().addLoaded("s1", Array.from({ length: CONTEXT_NOTES_MAX + 20 }, (_, i) => note(`n${i}`)));
    expect(tracker.getState().sessions.s1?.loaded).toHaveLength(CONTEXT_NOTES_MAX);
  });
});

describe("mergeNotes", () => {
  it("replaces a known note in place, keeps the last copy of a repeated id, and appends new ones", () => {
    const merged = mergeNotes([toContextNote(note("a")), toContextNote(note("b"))], [note("b", { title: "B1" }), note("c"), note("b", { title: "B2" })]);
    expect(merged.map((n) => [n.id, n.title])).toEqual([
      ["a", "Note a"],
      ["b", "B2"],
      ["c", "Note c"],
    ]);
  });

  it("skips ids in `skip`, stops appending at the cap but still replaces, and handles no items", () => {
    const full = Array.from({ length: CONTEXT_NOTES_MAX }, (_, i) => toContextNote(note(`n${i}`)));
    const merged = mergeNotes(full, [note("new"), note("n0", { title: "fresh" }), note("n1", { title: "skipped" })], new Set(["n1"]));
    expect(merged).toHaveLength(CONTEXT_NOTES_MAX);
    expect(merged[0]?.title).toBe("fresh");
    expect(merged[1]?.title).toBe("Note n1");
    expect(mergeNotes([], [])).toEqual([]);
  });
});

describe("recordUses", () => {
  it("lets a citation replace a search hit but keeps the first citation", () => {
    const searched = recordUses({}, ["a", "b"], "search", 1, "ignored");
    expect(searched).toEqual({ a: { how: "search", at: 1 }, b: { how: "search", at: 1 } });
    const cited = recordUses(searched, ["a"], "cited", 2, "shaped it");
    expect(cited.a).toEqual({ how: "cited", at: 2, why: "shaped it" });
    expect(recordUses(cited, ["a"], "cited", 3, "later").a).toEqual({ how: "cited", at: 2, why: "shaped it" });
    expect(recordUses(cited, ["a"], "search", 4, undefined).a?.how).toBe("cited");
  });

  it("returns an equal copy for no ids and does not mutate the input", () => {
    const used = { a: { how: "search" as const, at: 1 } };
    expect(recordUses(used, [], "cited", 2, undefined)).toEqual(used);
    recordUses(used, ["b"], "cited", 2, "x");
    expect(used).toEqual({ a: { how: "search", at: 1 } });
  });
});
