import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FLAIO_MCP_PENDING_TOOLS, offeredTools } from "../contracts/mcp-tools.js";
import type { TeamMemoryItem } from "../contracts/supervisor.js";
import { handleMcpToolCall } from "../mcp/bridge.js";
import { _clearMcpSessions, registerMcpSession } from "../mcp/session-registry.js";
import { handleToolCall, ToolInputError, ToolNotAllowedError, type ToolContext } from "../mcp/tool-handlers.js";
import { _clearToolHandlers, servableTools } from "../mcp/tool-registry.js";
import type { CliMemoryProposeMsg, CliMemorySearchMsg, CliMemoryUsageMsg } from "../relay/relay-protocol.js";
import { attachAll, registerMemoryToolHandlers } from "./memory-tools.js";
import { RELAY_NOT_CONNECTED_MESSAGE, TeamMemory } from "./team-memory.js";

function item(id: string, title: string): TeamMemoryItem {
  return { id, title, body: "body", scope: "repo", updatedAt: 7 };
}

let memory: TeamMemory;
let sent: Array<CliMemorySearchMsg | CliMemoryProposeMsg | CliMemoryUsageMsg>;
let connected: boolean;
let detach: () => void;

const sessionCtx: ToolContext = { ticketId: null, jobId: null, sessionId: "s1", worktreePath: "/work/api", toolset: "session" };

beforeEach(() => {
  _clearToolHandlers();
  _clearMcpSessions();
  sent = [];
  connected = true;
  let n = 0;
  memory = new TeamMemory({
    isEnabled: () => true,
    isRelayConnected: () => connected,
    getSessionCwd: (id) => (id === "s1" || id === "s-ticket" ? "/work/api" : undefined),
    getDetectedRepo: () => undefined,
    newRequestId: () => `req${++n}`,
  });
  memory.setSender((msg) => sent.push(msg));
  detach = registerMemoryToolHandlers(memory, {
    getSessionForTicket: (ticketId) => (ticketId === "t1" ? "s-ticket" : undefined),
  });
});

afterEach(() => {
  memory.dispose();
  detach();
  _clearToolHandlers();
  _clearMcpSessions();
});

describe("team memory tools", () => {
  it("are no longer pending and are offered to the toolsets that include them", () => {
    expect(FLAIO_MCP_PENDING_TOOLS).not.toContain("search_team_memory");
    expect(FLAIO_MCP_PENDING_TOOLS).not.toContain("propose_memory");
    expect(offeredTools("session").sort()).toEqual(["cite_team_memory", "create_ticket", "propose_memory", "search_team_memory"]);
    expect(offeredTools("ticket")).toEqual(expect.arrayContaining(["search_team_memory", "propose_memory"]));
    expect(offeredTools("pr_review")).not.toContain("search_team_memory");
    expect(offeredTools("pr_fix")).not.toContain("propose_memory");
  });

  it("search_team_memory answers from the delivered entries, with the default limit", async () => {
    memory.handleTeamMemory({
      type: "relay_team_memory",
      sessionId: "s1",
      orgId: "org1",
      repoFullName: "acme/api",
      entries: Array.from({ length: 8 }, (_, i) => item(`e${i}`, `Deploy note ${i}`)),
    });
    const out = await handleToolCall(sessionCtx, "search_team_memory", { query: "deploy" });
    expect(out.entries).toHaveLength(5);
    expect(out.entries[0]).toEqual({ id: "e0", title: "Deploy note 0", body: "body", scope: "repo", updatedAt: 7 });
    expect(sent).toEqual([]);
  });

  it("search_team_memory asks the relay for the calling session", async () => {
    const pending = handleToolCall(sessionCtx, "search_team_memory", { query: "billing", limit: 2 });
    await Promise.resolve();
    expect(sent).toEqual([
      { type: "cli_memory_search", requestId: "req1", sessionId: "s1", repoFullName: null, query: "billing", limit: 2 },
    ]);
    memory.handleSearchResult({ type: "relay_memory_search_result", requestId: "req1", entries: [item("b", "Billing")], error: null });
    await expect(pending).resolves.toEqual({ entries: [item("b", "Billing")] });
  });

  it("propose_memory sends the proposal with the default scope and returns the proposal id", async () => {
    const pending = handleToolCall(sessionCtx, "propose_memory", { title: "Deploys", body: "Use the workflow." });
    await Promise.resolve();
    expect(sent).toEqual([
      {
        type: "cli_memory_propose",
        requestId: "req1",
        sessionId: "s1",
        repoFullName: null,
        title: "Deploys",
        body: "Use the workflow.",
        scope: "repo",
      },
    ]);
    memory.handleProposeResult({ type: "relay_memory_propose_result", requestId: "req1", proposalId: "p1", error: null });
    await expect(pending).resolves.toMatchObject({ proposalId: "p1", status: "unknown" });
  });

  it("propose_memory accepts the product scope", async () => {
    const pending = handleToolCall(sessionCtx, "propose_memory", { title: "Money", body: "Amounts are in pence.", scope: "product" });
    await Promise.resolve();
    expect(sent[0]).toMatchObject({ type: "cli_memory_propose", sessionId: "s1", scope: "product" });
    memory.handleProposeResult({ type: "relay_memory_propose_result", requestId: "req1", proposalId: "p1", error: null, status: "active" });
    await expect(pending).resolves.toMatchObject({ proposalId: "p1", status: "active" });
  });

  it("a ticket session is resolved through its ticket when the binding names no session", async () => {
    memory.handleTeamMemory({
      type: "relay_team_memory",
      sessionId: "s-ticket",
      orgId: "org1",
      repoFullName: "acme/api",
      entries: [item("e1", "Deploy note")],
    });
    const ticketCtx: ToolContext = { ticketId: "t1", jobId: "j1", sessionId: null, worktreePath: "/work/api", toolset: "ticket" };
    await expect(handleToolCall(ticketCtx, "search_team_memory", { query: "deploy" })).resolves.toEqual({
      entries: [item("e1", "Deploy note")],
    });

    const unknownTicket: ToolContext = { ...ticketCtx, ticketId: "t2" };
    const pending = handleToolCall(unknownTicket, "propose_memory", { title: "T", body: "B", scope: "org" });
    await Promise.resolve();
    expect(sent[0]).toMatchObject({ type: "cli_memory_propose", sessionId: null, repoFullName: null, scope: "org" });
    memory.handleProposeResult({ type: "relay_memory_propose_result", requestId: "req1", proposalId: "p2", error: null });
    await expect(pending).resolves.toMatchObject({ proposalId: "p2" });
  });

  it("rejects invalid input before anything is sent", async () => {
    await expect(handleToolCall(sessionCtx, "search_team_memory", { query: "" })).rejects.toBeInstanceOf(ToolInputError);
    await expect(handleToolCall(sessionCtx, "search_team_memory", { query: "x", limit: 21 })).rejects.toBeInstanceOf(ToolInputError);
    await expect(handleToolCall(sessionCtx, "propose_memory", { title: "T" })).rejects.toBeInstanceOf(ToolInputError);
    expect(sent).toEqual([]);
  });

  it("stays closed to pull request agents", async () => {
    const prCtx: ToolContext = { ticketId: "r1", jobId: "j1", worktreePath: "/work/api", toolset: "pr_review" };
    await expect(handleToolCall(prCtx, "search_team_memory", { query: "deploy" })).rejects.toBeInstanceOf(ToolNotAllowedError);
  });

  it("reports a disconnected relay to the agent through the bridge", async () => {
    connected = false;
    const token = registerMcpSession({ ticketId: null, jobId: null, sessionId: "s1", toolset: "session", worktreePath: "/work/api" });
    const result = await handleMcpToolCall({ token, tool: "search_team_memory", input: { query: "deploy" } });
    expect(result).toEqual({ ok: false, code: "error", error: RELAY_NOT_CONNECTED_MESSAGE });
  });

  it("is offered to new agents only while team memory is enabled, and never by a process without the handlers", () => {
    // Attached without an enabled check (as above): offered.
    expect(servableTools("session")).toEqual(["search_team_memory", "propose_memory", "cite_team_memory"]);
    expect(servableTools("ticket")).toEqual(expect.arrayContaining(["complete_phase", "search_team_memory", "propose_memory"]));
    expect(servableTools("pr_review")).not.toContain("search_team_memory");

    detach();
    let enabled = false;
    detach = registerMemoryToolHandlers(memory, { getSessionForTicket: () => undefined, isEnabled: () => enabled });
    expect(servableTools("session")).toEqual([]);
    expect(servableTools("ticket")).toEqual([
      "get_ticket_context",
      "submit_plan",
      "ask_question",
      "record_decision",
      "report_progress",
      "complete_phase",
    ]);
    enabled = true;
    expect(servableTools("session")).toEqual(["search_team_memory", "propose_memory", "cite_team_memory"]);

    // A process that never attached them (the cloud runner, `flaio mcp`).
    detach();
    expect(servableTools("ticket")).not.toContain("search_team_memory");
    detach = registerMemoryToolHandlers(memory, { getSessionForTicket: () => undefined });
  });

  it("detaches both handlers", () => {
    detach();
    // Registering again must not throw "already registered".
    detach = registerMemoryToolHandlers(memory, { getSessionForTicket: () => undefined });
  });

  it("cite_team_memory records citations of delivered notes and reports them in a batch", async () => {
    memory.handleTeamMemory({ type: "relay_team_memory", sessionId: "s1", orgId: "org1", repoFullName: "acme/api", entries: [item("d1", "Deploys")] });
    const out = await handleToolCall(sessionCtx, "cite_team_memory", { ids: ["d1", "made-up"], why: "Ran the deploy workflow instead of a script." });
    expect(out).toEqual({ recorded: ["d1"], unknown: ["made-up"] });
    expect(sent).toEqual([]);
    memory.relayConnected();
    expect(sent).toEqual([
      { type: "cli_memory_usage", sessionId: "s1", uses: [{ id: "d1", how: "cited", at: expect.any(Number), why: "Ran the deploy workflow instead of a script." }] },
    ]);
  });

  it("cite_team_memory rejects an empty reason or no ids", async () => {
    await expect(handleToolCall(sessionCtx, "cite_team_memory", { ids: [], why: "x" })).rejects.toBeInstanceOf(ToolInputError);
    await expect(handleToolCall(sessionCtx, "cite_team_memory", { ids: ["a"], why: "   " })).rejects.toBeInstanceOf(ToolInputError);
    await expect(handleToolCall(sessionCtx, "cite_team_memory", { ids: ["a"] })).rejects.toBeInstanceOf(ToolInputError);
  });

  it("cite_team_memory is not offered to pull request agents", async () => {
    const prCtx: ToolContext = { ticketId: "t1", jobId: "j1", sessionId: null, worktreePath: "/w", toolset: "pr_review" };
    await expect(handleToolCall(prCtx, "cite_team_memory", { ids: ["a"], why: "x" })).rejects.toBeInstanceOf(ToolNotAllowedError);
  });
});

describe("attachAll", () => {
  it("attaches in order and detaches in reverse order", () => {
    const log: string[] = [];
    const reg = (name: string) => () => {
      log.push(`+${name}`);
      return () => log.push(`-${name}`);
    };
    const detach = attachAll([reg("a"), reg("b"), reg("c")]);
    detach();
    expect(log).toEqual(["+a", "+b", "+c", "-c", "-b", "-a"]);
  });

  it("detaches what was attached and rethrows when a registration fails; an empty list is a no-op", () => {
    const log: string[] = [];
    const ok = (name: string) => () => {
      log.push(`+${name}`);
      return () => log.push(`-${name}`);
    };
    const failing = () => {
      throw new Error("taken");
    };
    expect(() => attachAll([ok("a"), ok("b"), failing, ok("c")])).toThrow("taken");
    expect(log).toEqual(["+a", "+b", "-b", "-a"]);
    expect(() => attachAll([])()).not.toThrow();
  });
});
