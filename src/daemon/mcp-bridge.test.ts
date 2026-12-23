// The user-scope `flaio mcp` routes team memory tools through the daemon:
// protocol, the daemon's bridge, and a real socket round trip from the MCP
// process side (createProcessToolCaller / askDaemonTools).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TeamMemoryItem } from "../contracts/supervisor.js";
import type { CliMemoryProposeMsg, CliMemorySearchMsg, CliMemoryUsageMsg } from "../relay/relay-protocol.js";
import { TeamMemory } from "../memory/team-memory.js";
import {
  askDaemonTools,
  createProcessToolCaller,
  DAEMON_UNREACHABLE_MESSAGE,
  resolveDaemonToolset,
  resolveMcpRuntimeConfig,
  resolveOfferedTools,
} from "../mcp/server.js";
import { DaemonMcpBridge } from "./mcp-bridge.js";
import { parseDaemonMcpReply, requestDaemon } from "./mcp-client.js";
import { parseHookMessage, parseMcpMessage } from "./protocol.js";
import { DaemonSocketServer } from "./socket-server.js";

const note = (id: string, title: string): TeamMemoryItem => ({ id, title, body: "deploy with the workflow", scope: "repo", updatedAt: 1 });

const ticketResult = { id: "local_1", url: "https://flaio.ai/w/o/board", product: "Billing", sync: "none" as const, board: null, boards: [], message: "Ticket created." };

function setupBridge(opts: { enabled?: boolean; connected?: boolean; signedIn?: boolean } = {}) {
  const sent: Array<CliMemorySearchMsg | CliMemoryProposeMsg | CliMemoryUsageMsg> = [];
  const ticketCalls: unknown[] = [];
  const sessions = new Map([["obs-1", { pid: 4242, cwd: "/work/app" }]]);
  let n = 0;
  const memory = new TeamMemory({
    isEnabled: () => opts.enabled ?? true,
    isRelayConnected: () => opts.connected ?? true,
    getSessionCwd: (id) => sessions.get(id)?.cwd,
    getDetectedRepo: () => "acme/app",
    newRequestId: () => `req${++n}`,
  });
  memory.setSender((msg) => sent.push(msg));
  const bridge = new DaemonMcpBridge({
    memory,
    isEnabled: () => opts.enabled ?? true,
    canCreateTickets: () => opts.signedIn ?? false,
    createTicket: async (caller, input) => {
      ticketCalls.push({ caller, input });
      if (input.title === "fail") throw new Error("Could not create the ticket: no access.");
      return ticketResult;
    },
    findSession: (pid, cwd) => {
      for (const [id, s] of sessions) if (s.pid === pid && (!cwd || s.cwd === cwd)) return id;
      return null;
    },
  });
  return { memory, bridge, sent, ticketCalls };
}

describe("daemon protocol: MCP requests", () => {
  it("parses hello and tool calls, and keeps them apart from hook messages", () => {
    expect(parseMcpMessage(JSON.stringify({ v: 1, type: "mcp_hello" }))).toEqual({ type: "mcp_hello" });
    expect(parseMcpMessage(JSON.stringify({ v: 1, type: "mcp_tool_call", claudePid: 7, cwd: "/w", tool: "search_team_memory", input: { query: "x" } }))).toEqual({
      type: "mcp_tool_call",
      claudePid: 7,
      cwd: "/w",
      tool: "search_team_memory",
      input: { query: "x" },
    });
    expect(parseHookMessage(JSON.stringify({ v: 1, type: "mcp_hello" }))).toBeNull();
    expect(parseMcpMessage(JSON.stringify({ v: 1, type: "session_start", payload: {} }))).toBeNull();
  });

  it("rejects other versions, bad tool names and junk; a bad pid becomes 0", () => {
    expect(parseMcpMessage(JSON.stringify({ v: 2, type: "mcp_hello" }))).toBeNull();
    expect(parseMcpMessage(JSON.stringify({ v: 1, type: "mcp_tool_call", tool: "../rm -rf" }))).toBeNull();
    expect(parseMcpMessage("not json")).toBeNull();
    expect(parseMcpMessage(JSON.stringify({ v: 1, type: "mcp_tool_call", claudePid: -3, tool: "cite_team_memory" }))).toMatchObject({ claudePid: 0, cwd: "" });
  });

  it("parses replies defensively", () => {
    expect(parseDaemonMcpReply(JSON.stringify({ v: 1, type: "mcp_hello", tools: ["a", 3] }))).toEqual({ v: 1, type: "mcp_hello", tools: ["a"] });
    expect(parseDaemonMcpReply(JSON.stringify({ v: 1, type: "mcp_tool_result", ok: false }))).toMatchObject({ ok: false, error: "The Flaio daemon failed" });
    expect(parseDaemonMcpReply("{")).toBeNull();
    expect(parseDaemonMcpReply(JSON.stringify({ v: 1, type: "mcp_hello" }))).toBeNull();
  });
});

describe("DaemonMcpBridge", () => {
  it("serves the memory tools, none while memory is off", async () => {
    expect(await setupBridge().bridge.handle({ type: "mcp_hello" })).toEqual({
      v: 1,
      type: "mcp_hello",
      tools: ["search_team_memory", "propose_memory", "cite_team_memory"],
    });
    expect(await setupBridge({ enabled: false }).bridge.handle({ type: "mcp_hello" })).toMatchObject({ tools: [] });
  });

  it("serves create_ticket while signed in, also with memory off", async () => {
    expect(await setupBridge({ enabled: false, signedIn: true }).bridge.handle({ type: "mcp_hello" })).toMatchObject({ tools: ["create_ticket"] });
  });

  it("creates a ticket for the caller's directory and bound ticket, and answers failures as results", async () => {
    const { bridge, ticketCalls } = setupBridge({ signedIn: true });
    const call = (input: unknown, ticketId?: string) =>
      bridge.handle({ type: "mcp_tool_call", claudePid: 1, cwd: "/work/app", ...(ticketId ? { ticketId } : {}), tool: "create_ticket", input });
    expect(await call({ title: " Retry " }, "t1")).toEqual({ v: 1, type: "mcp_tool_result", ok: true, result: ticketResult });
    expect(await call({ title: "Other" })).toMatchObject({ ok: true });
    expect(ticketCalls).toEqual([
      { caller: { ticketId: "t1", cwd: "/work/app" }, input: { title: "Retry" } },
      { caller: { ticketId: null, cwd: "/work/app" }, input: { title: "Other" } },
    ]);
    expect(await call({ title: "fail" })).toMatchObject({ ok: false, error: "Could not create the ticket: no access." });
    expect(await call({ title: "  " })).toMatchObject({ ok: false, error: expect.stringContaining("Invalid input for create_ticket") });
    expect(ticketCalls).toHaveLength(3);
  });

  it("searches for the observed session of the calling claude, and cites what it found", async () => {
    const { memory, bridge, sent } = setupBridge();
    memory.handleTeamMemory({ type: "relay_team_memory", sessionId: "obs-1", orgId: "o", repoFullName: "acme/app", entries: [note("n1", "Deploys")] });
    const found = await bridge.handle({ type: "mcp_tool_call", claudePid: 4242, cwd: "/work/app", tool: "search_team_memory", input: { query: "deploy" } });
    expect(found).toEqual({ v: 1, type: "mcp_tool_result", ok: true, result: { entries: [note("n1", "Deploys")] } });
    const cited = await bridge.handle({ type: "mcp_tool_call", claudePid: 4242, cwd: "/work/app", tool: "cite_team_memory", input: { ids: ["n1"], why: "used the workflow" } });
    expect(cited).toEqual({ v: 1, type: "mcp_tool_result", ok: true, result: { recorded: ["n1"], unknown: [] } });
    memory.relayConnected();
    expect(sent.find((m) => m.type === "cli_memory_usage")).toMatchObject({ sessionId: "obs-1" });
  });

  it("adds a note with kind and visibility and passes the status back", async () => {
    const { memory, bridge, sent } = setupBridge();
    const pending = bridge.handle({
      type: "mcp_tool_call",
      claudePid: 4242,
      cwd: "/work/app",
      tool: "propose_memory",
      input: { title: "T", body: "B", kind: "gotcha", visibility: "team" },
    });
    await Promise.resolve();
    expect(sent[0]).toMatchObject({ type: "cli_memory_propose", sessionId: "obs-1", repoFullName: "acme/app", scope: "repo", kind: "gotcha", visibility: "team" });
    memory.handleProposeResult({ type: "relay_memory_propose_result", requestId: "req1", proposalId: "p1", error: null, status: "pending" });
    expect(await pending).toMatchObject({ ok: true, result: { proposalId: "p1", status: "pending" } });
  });

  it("forwards a product note from an observed session", async () => {
    const { memory, bridge, sent } = setupBridge();
    const pending = bridge.handle({ type: "mcp_tool_call", claudePid: 4242, cwd: "/work/app", tool: "propose_memory", input: { title: "T", body: "B", scope: "product" } });
    await Promise.resolve();
    expect(sent[0]).toMatchObject({ type: "cli_memory_propose", sessionId: "obs-1", scope: "product" });
    memory.handleProposeResult({ type: "relay_memory_propose_result", requestId: "req1", proposalId: "p1", error: null, status: "active" });
    expect(await pending).toMatchObject({ ok: true, result: { proposalId: "p1" } });
  });

  it("answers errors as results: bad input, other tools, no session to cite on, relay down", async () => {
    const { bridge } = setupBridge();
    expect(await bridge.handle({ type: "mcp_tool_call", claudePid: 4242, cwd: "/work/app", tool: "search_team_memory", input: { query: "" } })).toMatchObject({
      ok: false,
      error: expect.stringContaining("Invalid input for search_team_memory"),
    });
    expect(await bridge.handle({ type: "mcp_tool_call", claudePid: 4242, cwd: "/w", tool: "start_session", input: {} })).toMatchObject({
      ok: false,
      error: "Tool start_session is not served by the Flaio daemon",
    });
    expect(await bridge.handle({ type: "mcp_tool_call", claudePid: 1, cwd: "/w", tool: "cite_team_memory", input: { ids: ["n1"], why: "x" } })).toMatchObject({
      ok: false,
      error: expect.stringContaining("needs a Flaio session"),
    });
    const down = setupBridge({ connected: false });
    expect(await down.bridge.handle({ type: "mcp_tool_call", claudePid: 4242, cwd: "/work/app", tool: "propose_memory", input: { title: "T", body: "B" } })).toMatchObject({
      ok: false,
      error: expect.stringContaining("not connected"),
    });
  });
});

describe("flaio mcp -> daemon over the socket", () => {
  let root: string;
  let sock: string;
  let server: DaemonSocketServer | null = null;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "fdm-"));
    sock = path.join(root, "run", "d.sock");
  });
  afterEach(async () => {
    await server?.stop();
    server = null;
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function startDaemonSocket(opts: Parameters<typeof setupBridge>[0] = {}) {
    const ctx = setupBridge(opts);
    ctx.memory.handleTeamMemory({ type: "relay_team_memory", sessionId: "obs-1", orgId: "o", repoFullName: "acme/app", entries: [note("n1", "Deploys")] });
    server = new DaemonSocketServer({ socketPath: sock, onRequest: () => {}, onMcpRequest: (msg) => ctx.bridge.handle(msg) });
    await server.start();
    return ctx;
  }

  it("offers the memory tools of the session toolset to a user-scope server, and routes calls by claude pid", async () => {
    await startDaemonSocket();
    const cfg = resolveMcpRuntimeConfig({}, { FLAIO_DAEMON_SOCKET: sock, CLAUDE_PID: "4242" }, "/work/app", 1);
    expect(cfg).toMatchObject({ token: null, daemonSocket: sock, claudePid: 4242, toolsetExplicit: false });
    const tools = await askDaemonTools(cfg);
    expect(tools).toEqual(["search_team_memory", "propose_memory", "cite_team_memory"]);
    const toolset = await resolveDaemonToolset(cfg, tools);
    expect(toolset).toBe("session");
    expect(resolveOfferedTools({ ...cfg, toolset }, tools)).toEqual(tools);

    const call = createProcessToolCaller({ ...cfg, toolset }, tools);
    await expect(call("search_team_memory", { query: "deploy", limit: 5 })).resolves.toEqual({ entries: [note("n1", "Deploys")] });
    await expect(call("cite_team_memory", { ids: ["zzz"], why: "x" })).resolves.toEqual({ recorded: [], unknown: ["zzz"] });
  });

  it("routes create_ticket with the bound ticket over the socket", async () => {
    const { ticketCalls } = await startDaemonSocket({ signedIn: true });
    const cfg = resolveMcpRuntimeConfig({ ticket: "t1" }, { FLAIO_DAEMON_SOCKET: sock, CLAUDE_PID: "4242" }, "/work/app", 1);
    const tools = await askDaemonTools(cfg);
    expect(resolveOfferedTools(cfg, tools)).toContain("create_ticket");
    await expect(createProcessToolCaller(cfg, tools)("create_ticket", { title: "T" })).resolves.toEqual(ticketResult);
    expect(ticketCalls).toEqual([{ caller: { ticketId: "t1", cwd: "/work/app" }, input: { title: "T" } }]);
  });

  it("uses the parent pid when CLAUDE_PID is not set", () => {
    expect(resolveMcpRuntimeConfig({}, {}, "/w", 777).claudePid).toBe(777);
    expect(resolveMcpRuntimeConfig({}, { CLAUDE_PID: "junk" }, "/w", 1).claudePid).toBe(0);
  });

  it("keeps the old behaviour without a daemon: core tools only, standalone", async () => {
    const cfg = resolveMcpRuntimeConfig({}, { FLAIO_DAEMON_SOCKET: sock }, "/work/app", 1);
    const tools = await askDaemonTools(cfg, 300);
    expect(tools).toEqual([]);
    expect(await resolveDaemonToolset(cfg, tools)).toBe("ticket");
    expect(resolveOfferedTools(cfg, tools)).not.toContain("search_team_memory");
    expect(await requestDaemon(sock, { type: "mcp_hello" }, 300)).toEqual({ type: "not_sent" });
  });

  it("keeps a ticket toolset (explicit, or a bound ticket) and only adds the memory tools", async () => {
    await startDaemonSocket();
    const ticket = resolveMcpRuntimeConfig({ ticket: "t1" }, { FLAIO_DAEMON_SOCKET: sock }, "/work/app", 1);
    const tools = await askDaemonTools(ticket);
    expect(await resolveDaemonToolset(ticket, tools)).toBe("ticket");
    const offered = resolveOfferedTools(ticket, tools);
    expect(offered).toContain("get_ticket_context");
    expect(offered).toContain("search_team_memory");
    const explicit = resolveMcpRuntimeConfig({}, { FLAIO_DAEMON_SOCKET: sock, FLAIO_MCP_TOOLSET: "pr_review" }, "/w", 1);
    expect(await resolveDaemonToolset(explicit, tools)).toBe("pr_review");
  });

  it("fails a routed call clearly when the daemon went away", async () => {
    await startDaemonSocket();
    const cfg = resolveMcpRuntimeConfig({}, { FLAIO_DAEMON_SOCKET: sock, CLAUDE_PID: "4242" }, "/work/app", 1);
    const tools = await askDaemonTools(cfg);
    await server?.stop();
    server = null;
    await expect(createProcessToolCaller({ ...cfg, toolset: "session" }, tools)("search_team_memory", { query: "deploy", limit: 5 })).rejects.toThrow(
      DAEMON_UNREACHABLE_MESSAGE,
    );
  });

  it("passes the daemon's error through", async () => {
    await startDaemonSocket();
    const cfg = resolveMcpRuntimeConfig({}, { FLAIO_DAEMON_SOCKET: sock, CLAUDE_PID: "999" }, "/elsewhere", 1);
    await expect(createProcessToolCaller({ ...cfg, toolset: "session" }, await askDaemonTools(cfg))("cite_team_memory", { ids: ["n1"], why: "x" })).rejects.toThrow(
      /needs a Flaio session/,
    );
  });
});
