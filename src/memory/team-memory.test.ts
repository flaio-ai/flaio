import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TEAM_MEMORY_LIMITS, type TeamMemoryItem } from "../contracts/supervisor.js";
import type { CliMemoryProposeMsg, CliMemorySearchMsg, CliMemoryUsageMsg, RelayTeamMemoryMsg } from "../relay/relay-protocol.js";
import { MemoryRequestError } from "./pending-requests.js";
import {
  CITE_NEEDS_SESSION_MESSAGE,
  MEMORY_DISABLED_MESSAGE,
  MEMORY_REQUEST_TIMEOUT_MS,
  RELAY_NOT_CONNECTED_MESSAGE,
  PROPOSE_ACTIVE_MESSAGE,
  PROPOSE_PENDING_MESSAGE,
  PROPOSE_UNKNOWN_MESSAGE,
  PRODUCT_SCOPE_UNSUPPORTED_MESSAGE,
  TeamMemory,
} from "./team-memory.js";
import { USAGE_FLUSH_DELAY_MS } from "./usage-reporter.js";
import { contextCounts, createContextTracker, type ContextTrackerStore } from "./context-tracker.js";

function item(id: string, title: string, body = ""): TeamMemoryItem {
  return { id, title, body, scope: "repo", updatedAt: 1 };
}

function memoryMsg(sessionId: string, entries: TeamMemoryItem[], repoFullName = "acme/api"): RelayTeamMemoryMsg {
  return { type: "relay_team_memory", sessionId, orgId: "org1", repoFullName, entries };
}

function setup(opts: { enabled?: boolean; connected?: boolean; sender?: boolean; tracker?: ContextTrackerStore } = {}) {
  const state = { enabled: opts.enabled ?? true, connected: opts.connected ?? true };
  const sessions = new Map<string, string>([
    ["s1", "/work/api"],
    ["s2", "/work/web"],
  ]);
  const detected = new Map<string, string>();
  const sent: Array<CliMemorySearchMsg | CliMemoryProposeMsg | CliMemoryUsageMsg> = [];
  let n = 0;
  const memory = new TeamMemory({
    isEnabled: () => state.enabled,
    isRelayConnected: () => state.connected,
    getSessionCwd: (id) => sessions.get(id),
    getDetectedRepo: (id) => detected.get(id),
    now: () => 42,
    newRequestId: () => `req${++n}`,
    ...(opts.tracker ? { tracker: opts.tracker } : {}),
  });
  if (opts.sender !== false) memory.setSender((msg) => sent.push(msg));
  return { memory, state, sessions, detected, sent };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("relay_team_memory", () => {
  it("stores the entries of the session and replaces them on the next message", () => {
    const { memory } = setup();
    memory.handleTeamMemory(memoryMsg("s1", [item("a", "A"), item("b", "B")]));
    expect(memory.store.getForSession("s1")).toEqual({
      orgId: "org1",
      repoFullName: "acme/api",
      entries: [item("a", "A"), item("b", "B")],
      receivedAt: 42,
    });

    memory.handleTeamMemory(memoryMsg("s1", [item("c", "C")]));
    expect(memory.store.getForSession("s1")?.entries.map((e) => e.id)).toEqual(["c"]);

    memory.handleTeamMemory(memoryMsg("s1", []));
    expect(memory.store.getForSession("s1")?.entries).toEqual([]);
  });

  it("keeps sessions apart and remembers the set for the session's working directory", () => {
    const { memory } = setup();
    memory.handleTeamMemory(memoryMsg("s1", [item("a", "A")]));
    memory.handleTeamMemory(memoryMsg("s2", [item("w", "W")], "acme/web"));
    expect(memory.store.getForSession("s1")?.entries.map((e) => e.id)).toEqual(["a"]);
    expect(memory.store.getForSession("s2")?.entries.map((e) => e.id)).toEqual(["w"]);
    expect(memory.store.getForCwd("/work/web")?.repoFullName).toBe("acme/web");
  });

  it("drops a message for a session that does not exist", () => {
    const { memory } = setup();
    memory.handleTeamMemory(memoryMsg("gone", [item("a", "A")]));
    expect(memory.store.sessionIds()).toEqual([]);
  });

  it("stores nothing while memory is switched off", () => {
    const { memory } = setup({ enabled: false });
    memory.handleTeamMemory(memoryMsg("s1", [item("a", "A")]));
    expect(memory.store.getForSession("s1")).toBeUndefined();
    expect(memory.store.getForCwd("/work/api")).toBeUndefined();
  });

  it("never keeps more entries than one message may carry", () => {
    const { memory } = setup();
    const many = Array.from({ length: TEAM_MEMORY_LIMITS.syncMax + 5 }, (_, i) => item(`e${i}`, "E"));
    memory.handleTeamMemory(memoryMsg("s1", many));
    expect(memory.store.getForSession("s1")?.entries).toHaveLength(TEAM_MEMORY_LIMITS.syncMax);
  });

  it("clears a session's entries when the session closes", () => {
    const { memory } = setup();
    memory.handleTeamMemory(memoryMsg("s1", [item("a", "A")]));
    memory.handleTeamMemory(memoryMsg("s2", [item("w", "W")]));
    memory.sessionClosed("s1");
    expect(memory.store.getForSession("s1")).toBeUndefined();
    expect(memory.store.getForSession("s2")).toBeDefined();
    memory.forgetAll();
    expect(memory.store.getForSession("s2")).toBeUndefined();
    expect(memory.store.getForCwd("/work/api")).toBeUndefined();
  });
});

describe("search", () => {
  it("answers from the delivered set without asking the relay", async () => {
    const { memory, sent } = setup();
    memory.handleTeamMemory(memoryMsg("s1", [item("a", "Deploying"), item("b", "Testing"), item("c", "Deploy keys")]));
    await expect(memory.search({ sessionId: "s1" }, "deploy", 1)).resolves.toEqual([item("a", "Deploying")]);
    expect(sent).toEqual([]);
  });

  it("asks the relay when the delivered set has no match, and returns the answer for its request id", async () => {
    const { memory, sent } = setup();
    memory.handleTeamMemory(memoryMsg("s1", [item("a", "Deploying")]));
    const first = memory.search({ sessionId: "s1" }, "billing", 3);
    const second = memory.search({ sessionId: "s1" }, "invoices", 5);
    expect(sent).toEqual([
      { type: "cli_memory_search", requestId: "req1", sessionId: "s1", repoFullName: "acme/api", query: "billing", limit: 3 },
      { type: "cli_memory_search", requestId: "req2", sessionId: "s1", repoFullName: "acme/api", query: "invoices", limit: 5 },
    ]);

    // Answers arrive out of order.
    memory.handleSearchResult({ type: "relay_memory_search_result", requestId: "req2", entries: [item("i", "Invoices")], error: null });
    memory.handleSearchResult({ type: "relay_memory_search_result", requestId: "req1", entries: [item("x", "Billing")], error: null });
    await expect(first).resolves.toEqual([item("x", "Billing")]);
    await expect(second).resolves.toEqual([item("i", "Invoices")]);
  });

  it("asks the relay when nothing was delivered, with the detected repository when there is one", async () => {
    const { memory, sent, detected } = setup();
    detected.set("s2", "acme/web");
    const pending = memory.search({ sessionId: "s2" }, "deploy", 5);
    const unknown = memory.search({ sessionId: null }, "deploy", 5);
    expect(sent[0]).toMatchObject({ sessionId: "s2", repoFullName: "acme/web" });
    expect(sent[1]).toMatchObject({ sessionId: null, repoFullName: null });
    memory.handleSearchResult({ type: "relay_memory_search_result", requestId: "req1", entries: [], error: null });
    memory.handleSearchResult({ type: "relay_memory_search_result", requestId: "req2", entries: [], error: null });
    await expect(pending).resolves.toEqual([]);
    await expect(unknown).resolves.toEqual([]);
  });

  it("never returns more than the limit", async () => {
    const { memory } = setup();
    const pending = memory.search({ sessionId: "s1" }, "deploy", 2);
    memory.handleSearchResult({
      type: "relay_memory_search_result",
      requestId: "req1",
      entries: [item("a", "A"), item("b", "B"), item("c", "C")],
      error: null,
    });
    await expect(pending).resolves.toHaveLength(2);
  });

  it("fails with the relay's error", async () => {
    const { memory } = setup();
    const pending = memory.search({ sessionId: "s1" }, "deploy", 5);
    const outcome = expect(pending).rejects.toThrow("Team memory search failed: no organisation for the session");
    memory.handleSearchResult({ type: "relay_memory_search_result", requestId: "req1", entries: [], error: "no organisation for the session" });
    await outcome;
  });

  it("fails with a clear error after the timeout, and drops the late answer", async () => {
    const { memory } = setup();
    const pending = memory.search({ sessionId: "s1" }, "deploy", 5);
    const outcome = expect(pending).rejects.toThrow(/did not answer the team memory search within 15 s/);
    await vi.advanceTimersByTimeAsync(MEMORY_REQUEST_TIMEOUT_MS);
    await outcome;
    // Late answer: nothing waits for it, nothing throws.
    memory.handleSearchResult({ type: "relay_memory_search_result", requestId: "req1", entries: [item("a", "A")], error: null });
  });

  it("fails with a clear error when the relay is not connected and nothing was delivered", async () => {
    const { memory, sent } = setup({ connected: false });
    await expect(memory.search({ sessionId: "s1" }, "deploy", 5)).rejects.toThrow(new MemoryRequestError(RELAY_NOT_CONNECTED_MESSAGE));
    expect(sent).toEqual([]);

    const noSender = setup({ sender: false });
    await expect(noSender.memory.search({ sessionId: "s1" }, "deploy", 5)).rejects.toThrow(RELAY_NOT_CONNECTED_MESSAGE);
  });

  it("uses the delivered set alone while the relay is not connected", async () => {
    const { memory, sent, state } = setup();
    memory.handleTeamMemory(memoryMsg("s1", [item("a", "Deploying")]));
    state.connected = false;
    await expect(memory.search({ sessionId: "s1" }, "deploy", 5)).resolves.toEqual([item("a", "Deploying")]);
    await expect(memory.search({ sessionId: "s1" }, "billing", 5)).resolves.toEqual([]);
    expect(sent).toEqual([]);
  });

  it("fails open requests when the relay disconnects", async () => {
    const { memory } = setup();
    const search = memory.search({ sessionId: "s1" }, "deploy", 5);
    const propose = memory.propose({ sessionId: "s1" }, { title: "T", body: "B", scope: "repo" });
    const outcomes = Promise.all([
      expect(search).rejects.toThrow(RELAY_NOT_CONNECTED_MESSAGE),
      expect(propose).rejects.toThrow(RELAY_NOT_CONNECTED_MESSAGE),
    ]);
    memory.relayDisconnected();
    await outcomes;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refuses while memory is switched off", async () => {
    const { memory, sent } = setup({ enabled: false });
    await expect(memory.search({ sessionId: "s1" }, "deploy", 5)).rejects.toThrow(MEMORY_DISABLED_MESSAGE);
    await expect(memory.propose({ sessionId: "s1" }, { title: "T", body: "B", scope: "repo" })).rejects.toThrow(MEMORY_DISABLED_MESSAGE);
    expect(sent).toEqual([]);
  });
});

describe("propose", () => {
  it("sends the proposal and returns the id of the pending entry", async () => {
    const { memory, sent } = setup();
    memory.handleTeamMemory(memoryMsg("s1", []));
    const pending = memory.propose({ sessionId: "s1" }, { title: "Deploys", body: "Use the workflow.", scope: "team" });
    expect(sent).toEqual([
      {
        type: "cli_memory_propose",
        requestId: "req1",
        sessionId: "s1",
        repoFullName: "acme/api",
        title: "Deploys",
        body: "Use the workflow.",
        scope: "team",
      },
    ]);
    memory.handleProposeResult({ type: "relay_memory_propose_result", requestId: "req1", proposalId: "p9", error: null });
    // An older relay does not say the status: the agent hears both possibilities.
    await expect(pending).resolves.toEqual({ proposalId: "p9", status: "unknown", message: PROPOSE_UNKNOWN_MESSAGE });
  });

  it("sends kind and visibility, and tells the agent when its note is live", async () => {
    const { memory, sent } = setup();
    const pending = memory.propose({ sessionId: "s1" }, { title: "T", body: "B", scope: "repo", kind: "gotcha", visibility: "team" });
    expect(sent[0]).toMatchObject({ type: "cli_memory_propose", kind: "gotcha", visibility: "team" });
    memory.handleProposeResult({ type: "relay_memory_propose_result", requestId: "req1", proposalId: "p1", error: null, status: "active" });
    await expect(pending).resolves.toEqual({ proposalId: "p1", status: "active", message: PROPOSE_ACTIVE_MESSAGE });
  });

  it("tells the agent when its note waits for approval", async () => {
    const { memory, sent } = setup();
    const pending = memory.propose({ sessionId: "s1" }, { title: "T", body: "B", scope: "org" });
    expect(sent[0]).not.toHaveProperty("kind");
    expect(sent[0]).not.toHaveProperty("visibility");
    memory.handleProposeResult({ type: "relay_memory_propose_result", requestId: "req1", proposalId: "p2", error: null, status: "pending" });
    const outcome = await pending;
    expect(outcome).toEqual({ proposalId: "p2", status: "pending", message: PROPOSE_PENDING_MESSAGE });
    expect(outcome.message).toContain("approves");
  });

  it("sends a product note without naming a product and reports what the relay did", async () => {
    const { memory, sent } = setup();
    const pending = memory.propose({ sessionId: "s1" }, { title: "T", body: "B", scope: "product" });
    expect(sent).toEqual([
      { type: "cli_memory_propose", requestId: "req1", sessionId: "s1", repoFullName: null, title: "T", body: "B", scope: "product" },
    ]);
    memory.handleProposeResult({ type: "relay_memory_propose_result", requestId: "req1", proposalId: "p1", error: null, status: "pending" });
    await expect(pending).resolves.toEqual({ proposalId: "p1", status: "pending", message: PROPOSE_PENDING_MESSAGE });
  });

  it("tells the agent to use a repo note when the relay predates product notes, and sends nothing more", async () => {
    const { memory, sent } = setup();
    const pending = memory.propose({ sessionId: "s1" }, { title: "T", body: "B", scope: "product" });
    const failed = expect(pending).rejects.toThrow(`The note was not added: ${PRODUCT_SCOPE_UNSUPPORTED_MESSAGE}`);
    memory.handleProposeResult({ type: "relay_memory_propose_result", requestId: "req1", proposalId: null, error: 'scope must be "repo", "team" or "org".' });
    await failed;
    expect(sent).toHaveLength(1);
  });

  it.each([
    ["product", "This session's work has no product you can add a note to. Use scope \"repo\"."],
    ["repo", 'scope must be "repo", "team" or "org".'],
  ] as const)("passes the relay's own error through for a %s note", async (scope, error) => {
    const { memory } = setup();
    const pending = memory.propose({ sessionId: "s1" }, { title: "T", body: "B", scope });
    const failed = expect(pending).rejects.toThrow(`The note was not added: ${error}`);
    memory.handleProposeResult({ type: "relay_memory_propose_result", requestId: "req1", proposalId: null, error });
    await failed;
  });

  it("does not mix up search and propose answers that share an id", async () => {
    const { memory } = setup();
    const search = memory.search({ sessionId: "s1" }, "deploy", 5);
    const propose = memory.propose({ sessionId: "s1" }, { title: "T", body: "B", scope: "repo" });
    // Both are "req1"/"req2" from the same counter here; a propose result never settles a search.
    memory.handleProposeResult({ type: "relay_memory_propose_result", requestId: "req1", proposalId: "wrong", error: null });
    memory.handleProposeResult({ type: "relay_memory_propose_result", requestId: "req2", proposalId: "p1", error: null });
    await expect(propose).resolves.toMatchObject({ proposalId: "p1" });
    memory.handleSearchResult({ type: "relay_memory_search_result", requestId: "req1", entries: [], error: null });
    await expect(search).resolves.toEqual([]);
  });

  it("fails with the relay's error, or when no id comes back", async () => {
    const { memory } = setup();
    const refused = memory.propose({ sessionId: "s1" }, { title: "T", body: "B", scope: "org" });
    const a = expect(refused).rejects.toThrow("The note was not added: not allowed");
    memory.handleProposeResult({ type: "relay_memory_propose_result", requestId: "req1", proposalId: null, error: "not allowed" });
    await a;

    const empty = memory.propose({ sessionId: "s1" }, { title: "T", body: "B", scope: "org" });
    const b = expect(empty).rejects.toThrow("no id returned");
    memory.handleProposeResult({ type: "relay_memory_propose_result", requestId: "req2", proposalId: null, error: null });
    await b;
  });

  it("fails with a clear error when the relay is not connected", async () => {
    const { memory, sent } = setup({ connected: false });
    await expect(memory.propose({ sessionId: "s1" }, { title: "T", body: "B", scope: "repo" })).rejects.toThrow(RELAY_NOT_CONNECTED_MESSAGE);
    expect(sent).toEqual([]);
  });

  it("fails after the timeout and says the proposal may have been recorded", async () => {
    const { memory } = setup();
    const pending = memory.propose({ sessionId: "s1" }, { title: "T", body: "B", scope: "repo" });
    const outcome = expect(pending).rejects.toThrow(/did not confirm the note within 15 s; it may or may not have been added/);
    await vi.advanceTimersByTimeAsync(MEMORY_REQUEST_TIMEOUT_MS);
    await outcome;
  });
});

describe("usage tracking", () => {
  const usageMsgs = (sent: Array<{ type: string }>) => sent.filter((m): m is CliMemoryUsageMsg => m.type === "cli_memory_usage");

  it("reports hits answered from the delivered set, batched after the delay", async () => {
    const { memory, sent } = setup();
    memory.handleTeamMemory(memoryMsg("s1", [item("a", "Deploy steps"), item("b", "Deploy rollback")]));
    await memory.search({ sessionId: "s1" }, "deploy", 5);
    await memory.search({ sessionId: "s1" }, "deploy", 5);
    expect(usageMsgs(sent)).toEqual([]);
    vi.advanceTimersByTime(USAGE_FLUSH_DELAY_MS);
    expect(usageMsgs(sent)).toEqual([
      { type: "cli_memory_usage", sessionId: "s1", uses: [{ id: "a", how: "search", at: 42 }, { id: "b", how: "search", at: 42 }] },
    ]);
  });

  it("reports hits the relay answered", async () => {
    const { memory, sent } = setup();
    const pending = memory.search({ sessionId: "s1" }, "billing", 5);
    memory.handleSearchResult({ type: "relay_memory_search_result", requestId: "req1", entries: [item("r", "Billing")], error: null });
    await pending;
    vi.advanceTimersByTime(USAGE_FLUSH_DELAY_MS);
    expect(usageMsgs(sent)[0]?.uses).toEqual([{ id: "r", how: "search", at: 42 }]);
  });

  it("does not report searches without a session, or with no hits", async () => {
    const { memory, sent } = setup();
    memory.handleTeamMemory(memoryMsg("s1", [item("a", "Deploy")]));
    const pending = memory.search({ sessionId: null }, "deploy", 5);
    memory.handleSearchResult({ type: "relay_memory_search_result", requestId: "req1", entries: [item("a", "Deploy")], error: null });
    await pending;
    const empty = memory.search({ sessionId: "s1" }, "nothing", 5);
    memory.handleSearchResult({ type: "relay_memory_search_result", requestId: "req2", entries: [], error: null });
    await empty;
    vi.advanceTimersByTime(USAGE_FLUSH_DELAY_MS);
    expect(usageMsgs(sent)).toEqual([]);
  });

  it("cites delivered notes and notes found by search, never unknown ids", async () => {
    const { memory, sent } = setup();
    memory.handleTeamMemory(memoryMsg("s1", [item("a", "A")]));
    const pending = memory.search({ sessionId: "s1" }, "billing", 5);
    memory.handleSearchResult({ type: "relay_memory_search_result", requestId: "req1", entries: [item("f", "Billing")], error: null });
    await pending;
    expect(memory.cite({ sessionId: "s1" }, ["a", "f", "x", "a"], "Followed both notes")).toEqual({ recorded: ["a", "f"], unknown: ["x"] });
    // Another session never got "a".
    expect(memory.cite({ sessionId: "s2" }, ["a"], "why")).toEqual({ recorded: [], unknown: ["a"] });
    vi.advanceTimersByTime(USAGE_FLUSH_DELAY_MS);
    const cited = usageMsgs(sent).flatMap((m) => m.uses).filter((u) => u.how === "cited");
    expect(cited).toEqual([
      { id: "a", how: "cited", at: 42, why: "Followed both notes" },
      { id: "f", how: "cited", at: 42, why: "Followed both notes" },
    ]);
    expect(usageMsgs(sent).every((m) => m.sessionId === "s1")).toBe(true);
  });

  it("refuses to cite without a session or while memory is off", () => {
    expect(() => setup().memory.cite({ sessionId: null }, ["a"], "why")).toThrow(CITE_NEEDS_SESSION_MESSAGE);
    expect(() => setup({ enabled: false }).memory.cite({ sessionId: "s1" }, ["a"], "why")).toThrow(MEMORY_DISABLED_MESSAGE);
  });

  it("keeps uses while the relay is away and sends them when it reconnects", () => {
    const { memory, sent, state } = setup({ connected: false });
    memory.handleTeamMemory(memoryMsg("s1", [item("a", "A")]));
    memory.cite({ sessionId: "s1" }, ["a"], "why");
    vi.advanceTimersByTime(USAGE_FLUSH_DELAY_MS);
    expect(usageMsgs(sent)).toEqual([]);
    expect(memory.pendingUsage("s1")).toBe(1);
    state.connected = true;
    memory.relayConnected();
    expect(usageMsgs(sent)).toHaveLength(1);
  });

  it("sends a closing session's uses at once, and logout drops unsent ones", () => {
    const { memory, sent, state } = setup();
    memory.handleTeamMemory(memoryMsg("s1", [item("a", "A")]));
    memory.cite({ sessionId: "s1" }, ["a"], "why");
    memory.sessionClosed("s1");
    expect(usageMsgs(sent)).toHaveLength(1);

    state.connected = false;
    memory.handleTeamMemory(memoryMsg("s2", [item("b", "B")]));
    memory.cite({ sessionId: "s2" }, ["b"], "why");
    memory.forgetAll();
    expect(memory.pendingUsage()).toBe(0);
  });
});

describe("session context for the TUI (K5)", () => {
  it("counts delivered notes as loaded, and searches and citations as used, live", async () => {
    const tracker = createContextTracker(() => 42);
    const { memory } = setup({ tracker });
    memory.handleTeamMemory(memoryMsg("s1", [item("a", "Deploy with the workflow", "deploy"), item("b", "Style")]));
    expect(contextCounts(tracker.getState().sessions.s1)).toEqual({ loaded: 2, used: 0 });

    await memory.search({ sessionId: "s1" }, "deploy", 5);
    expect(tracker.getState().sessions.s1?.used.a).toMatchObject({ how: "search" });

    memory.cite({ sessionId: "s1" }, ["b", "never-seen"], "kept the style");
    const view = tracker.getState().sessions.s1;
    expect(view?.used.b).toEqual({ how: "cited", at: 42, why: "kept the style" });
    expect(view?.used["never-seen"]).toBeUndefined();
    expect(contextCounts(view)).toEqual({ loaded: 2, used: 2 });
  });

  it("forgets a closed session, and everything on logout", () => {
    const tracker = createContextTracker();
    const { memory } = setup({ tracker });
    memory.handleTeamMemory(memoryMsg("s1", [item("a", "A")]));
    memory.handleTeamMemory(memoryMsg("s2", [item("b", "B")]));
    memory.sessionClosed("s1");
    expect(tracker.getState().sessions.s1).toBeUndefined();
    memory.forgetAll();
    expect(tracker.getState().sessions).toEqual({});
  });

  it("does not track a delivery for a session that is gone", () => {
    const tracker = createContextTracker();
    const { memory } = setup({ tracker });
    memory.handleTeamMemory(memoryMsg("ghost", [item("a", "A")]));
    expect(tracker.getState().sessions.ghost).toBeUndefined();
  });
});
