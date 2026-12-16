import { describe, expect, it } from "vitest";
import type { TeamMemoryItem } from "../contracts/supervisor.js";
import { MEMORY_CWD_CACHE_MAX, searchEntries, TeamMemoryStore, type DeliveredMemory } from "./memory-store.js";

function item(id: string, title: string, body = "", updatedAt = 1): TeamMemoryItem {
  return { id, title, body, scope: "repo", updatedAt };
}

function delivered(entries: TeamMemoryItem[], repoFullName = "acme/api"): DeliveredMemory {
  return { orgId: "org1", repoFullName, entries, receivedAt: 1 };
}

describe("TeamMemoryStore", () => {
  it("keeps one set per session and replaces it on the next delivery", () => {
    const store = new TeamMemoryStore();
    store.setForSession("s1", delivered([item("a", "A")]), "/repo");
    store.setForSession("s2", delivered([item("b", "B")], "acme/web"), "/web");
    expect(store.getForSession("s1")?.entries.map((e) => e.id)).toEqual(["a"]);
    expect(store.getForSession("s2")?.repoFullName).toBe("acme/web");

    store.setForSession("s1", delivered([item("c", "C"), item("d", "D")]), "/repo");
    expect(store.getForSession("s1")?.entries.map((e) => e.id)).toEqual(["c", "d"]);
    expect(store.getForSession("s2")?.entries.map((e) => e.id)).toEqual(["b"]);

    // An empty delivery is a set too: everything was archived.
    store.setForSession("s1", delivered([]), "/repo");
    expect(store.getForSession("s1")?.entries).toEqual([]);
    expect(store.sessionIds().sort()).toEqual(["s1", "s2"]);
  });

  it("drops a closed session's set but remembers the working directory's", () => {
    const store = new TeamMemoryStore();
    store.setForSession("s1", delivered([item("a", "A")]), "/repo/");
    store.clearSession("s1");
    expect(store.getForSession("s1")).toBeUndefined();
    expect(store.getForCwd("/repo")?.entries.map((e) => e.id)).toEqual(["a"]);
    expect(store.getForCwd("/elsewhere")).toBeUndefined();
  });

  it("never hands a private team note to another session through the directory cache", () => {
    const store = new TeamMemoryStore();
    const priv: TeamMemoryItem = { ...item("p", "Private"), scope: "team", layer: "team", visibility: "team" };
    store.setForSession("s1", delivered([item("a", "A"), priv]), "/repo");
    // The session it was delivered to keeps it.
    expect(store.getForSession("s1")?.entries.map((e) => e.id)).toEqual(["a", "p"]);
    expect(store.getForCwd("/repo")?.entries.map((e) => e.id)).toEqual(["a"]);
  });

  it("does not remember a set whose working directory is unknown", () => {
    const store = new TeamMemoryStore();
    store.setForSession("s1", delivered([item("a", "A")]));
    expect(store.getForSession("s1")).toBeDefined();
    expect(store.getForCwd("/repo")).toBeUndefined();
  });

  it("remembers a bounded number of working directories, newest kept", () => {
    const store = new TeamMemoryStore();
    for (let i = 0; i <= MEMORY_CWD_CACHE_MAX; i++) store.setForSession(`s${i}`, delivered([item(`e${i}`, "E")]), `/repo${i}`);
    expect(store.getForCwd("/repo0")).toBeUndefined();
    expect(store.getForCwd("/repo1")).toBeDefined();
    expect(store.getForCwd(`/repo${MEMORY_CWD_CACHE_MAX}`)).toBeDefined();

    // A fresh delivery moves a directory to the newest end.
    store.setForSession("s1", delivered([item("again", "E")]), "/repo1");
    store.setForSession("sx", delivered([item("x", "E")]), "/repox");
    expect(store.getForCwd("/repo1")?.entries[0]?.id).toBe("again");
    expect(store.getForCwd("/repo2")).toBeUndefined();
  });

  it("forgets everything on clear", () => {
    const store = new TeamMemoryStore();
    store.setForSession("s1", delivered([item("a", "A")]), "/repo");
    store.clear();
    expect(store.getForSession("s1")).toBeUndefined();
    expect(store.getForCwd("/repo")).toBeUndefined();
  });
});

describe("searchEntries", () => {
  const entries = [
    item("deploy", "Deploying the API", "Use the release workflow; never deploy from a laptop."),
    item("tests", "Running tests", "vitest runs with npm test. Deploy previews run them too."),
    item("style", "Code style", "Imports use .js extensions."),
  ];

  it("returns entries that contain a word of the query, title matches first", () => {
    expect(searchEntries(entries, "how do I deploy?", 5).map((e) => e.id)).toEqual(["deploy", "tests"]);
  });

  it("ranks entries matching more words higher and keeps delivered order on ties", () => {
    expect(searchEntries(entries, "npm test deploy", 5).map((e) => e.id)).toEqual(["tests", "deploy"]);
    expect(searchEntries(entries, "the", 5).map((e) => e.id)).toEqual(["deploy", "tests"]);
  });

  it("honours the limit", () => {
    expect(searchEntries(entries, "deploy", 1).map((e) => e.id)).toEqual(["deploy"]);
  });

  it("returns nothing when no word matches or the query has no words", () => {
    expect(searchEntries(entries, "kubernetes", 5)).toEqual([]);
    expect(searchEntries(entries, "?! -", 5)).toEqual([]);
  });

  it("is case-insensitive and handles non-ASCII words", () => {
    expect(searchEntries([item("gr", "Ανάπτυξη", "οδηγίες")], "ΑΝΆΠΤΥΞΗ", 5).map((e) => e.id)).toEqual(["gr"]);
  });
});
