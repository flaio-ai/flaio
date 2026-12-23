import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FLAIO_MCP_TOOLSETS, offeredTools, type FlaioMcpToolName, type FlaioMcpToolset } from "../contracts/mcp-tools.js";
import { TICKET_OUTCOME_UNKNOWN } from "../contracts/create-ticket-tool.js";
import { ticketPhaseBus } from "../contracts/ticket-phase-bus.js";
import { HookServer } from "../hooks/hook-server.js";
import { readWorkspace, writeBrief } from "../workspace/ticket-workspace.js";
import {
  buildServerInstructions,
  createFlaioMcpServer,
  createProcessToolCaller,
  parseServableToolsEnv,
  resolveMcpRuntimeConfig,
  resolveOfferedTools,
  type ToolCaller,
} from "./server.js";
import { _clearMcpSessions, registerMcpSession } from "./session-registry.js";

let wt: string;

beforeEach(() => {
  wt = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-mcp-test-"));
  _clearMcpSessions();
});

afterEach(() => {
  fs.rmSync(wt, { recursive: true, force: true });
  ticketPhaseBus.removeAllListeners();
});

async function connect(callTool: ToolCaller, toolset?: FlaioMcpToolset, tools?: readonly FlaioMcpToolName[]) {
  const server = createFlaioMcpServer({ callTool, version: "test", ...(toolset ? { toolset } : {}), ...(tools ? { tools } : {}) });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return { client, server };
}

describe("Flaio MCP server", () => {
  it("registers exactly the contract tools", async () => {
    const { client } = await connect(async () => ({ ok: true }));
    const { tools } = await client.listTools();
    // The toolset minus the tools that have no handler yet (FLAIO_MCP_PENDING_TOOLS).
    expect(tools.map((t) => t.name).sort()).toEqual(offeredTools("ticket").sort());
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "ask_product",
        "ask_question",
        "cite_team_memory",
        "complete_phase",
        "create_ticket",
        "get_ticket_context",
        "propose_memory",
        "record_decision",
        "report_progress",
        "search_team_memory",
        "submit_plan",
      ],
    );
    expect(tools.map((t) => t.name)).not.toContain("submit_review");
    for (const t of tools) expect(t.description).toBeTruthy();
  });

  it("registers only the PR review tools for a pr_review session", async () => {
    const calls: unknown[] = [];
    const { client } = await connect(async (tool, input) => {
      calls.push({ tool, input });
      return { ok: true };
    }, "pr_review");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["get_ticket_context", "report_progress", "submit_review"]);
    const ok = await client.callTool({ name: "submit_review", arguments: { verdict: "approve", summary: "Looks right." } });
    expect(ok.isError).toBeFalsy();
    expect(calls).toEqual([
      { tool: "submit_review", input: { verdict: "approve", summary: "Looks right.", findings: [], checkedClean: [] } },
    ]);
    const bad = await client.callTool({ name: "submit_review", arguments: { verdict: "lgtm", summary: "x" } });
    expect(bad.isError).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("registers only the tools it is given, and its instructions name no other", async () => {
    const core = offeredTools("ticket").filter((t) => !t.includes("memory") && t !== "ask_product" && t !== "create_ticket");
    const { client } = await connect(async () => ({ ok: true }), "ticket", core);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["ask_question", "complete_phase", "get_ticket_context", "record_decision", "report_progress", "submit_plan"],
    );
    expect(client.getInstructions()).toContain("complete_phase");
    expect(client.getInstructions()).not.toMatch(/memory|ask_product|create_ticket/i);

    // A tool outside the toolset is ignored even when it is named.
    const review = await connect(async () => ({ ok: true }), "pr_review", ["submit_review", "search_team_memory", "submit_plan"]);
    expect((await review.client.listTools()).tools.map((t) => t.name)).toEqual(["submit_review"]);
  });

  it("reads the toolset from FLAIO_MCP_TOOLSET", () => {
    expect(resolveMcpRuntimeConfig({}, { FLAIO_MCP_TOOLSET: "pr_fix" }, "/w").toolset).toBe("pr_fix");
    expect(resolveMcpRuntimeConfig({}, { FLAIO_MCP_TOOLSET: "bogus" }, "/w").toolset).toBe("ticket");
    expect(resolveMcpRuntimeConfig({}, {}, "/w").toolset).toBe("ticket");
  });

  it("validates input and passes parsed data (with defaults) to the caller", async () => {
    const calls: unknown[] = [];
    const { client } = await connect(async (tool, input) => {
      calls.push({ tool, input });
      return { ok: true };
    });
    const ok = await client.callTool({ name: "complete_phase", arguments: { result: "success", summary: "done" } });
    expect(ok.isError).toBeFalsy();
    expect(ok.structuredContent).toEqual({ ok: true });
    expect(calls).toEqual([{ tool: "complete_phase", input: { result: "success", summary: "done", testsRun: [] } }]);

    const bad = await client.callTool({ name: "complete_phase", arguments: { result: "maybe", summary: "x" } });
    expect(bad.isError).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("surfaces caller errors as tool errors", async () => {
    const { client } = await connect(async () => {
      throw new Error("boom");
    });
    const r = await client.callTool({ name: "get_ticket_context", arguments: {} });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toContain("boom");
  });

  it("standalone mode persists to the workspace (no CLI)", async () => {
    await writeBrief(wt, "Standalone brief");
    const cfg = resolveMcpRuntimeConfig({ ticket: "t1" }, { FLAIO_TICKET_WORKTREE: wt }, "/nowhere");
    const { client } = await connect(createProcessToolCaller(cfg));
    await client.callTool({ name: "record_decision", arguments: { title: "D", rationale: "R" } });
    const ctx = await client.callTool({ name: "get_ticket_context", arguments: {} });
    expect(ctx.structuredContent).toMatchObject({ ticketId: "t1", briefMarkdown: "Standalone brief\n" });
    expect((ctx.structuredContent as { decisionsMarkdown: string }).decisionsMarkdown).toContain("## D");
  });

  it("standalone mode picks the ticket from workspace state, errors when unbound", async () => {
    const unbound = resolveMcpRuntimeConfig({ ticket: "${FLAIO_TICKET_ID}" }, {}, wt);
    expect(unbound.ticketId).toBeNull();
    const { client } = await connect(createProcessToolCaller(unbound));
    const r = await client.callTool({ name: "get_ticket_context", arguments: {} });
    expect(r.isError).toBe(true);

    await writeBrief(wt, "b", { ticketId: "from-state", jobId: null });
    const r2 = await client.callTool({ name: "get_ticket_context", arguments: {} });
    expect(r2.structuredContent).toMatchObject({ ticketId: "from-state" });
  });

  it("bridged mode forwards over the hook server and emits on the ticketPhaseBus", async () => {
    const socketPath = path.join(os.tmpdir(), `flaio-hs-${process.pid}-${Date.now()}.sock`);
    const hookServer = new HookServer({ socketPath });
    await hookServer.start();
    try {
      const token = registerMcpSession({ ticketId: "t42", jobId: "j42", worktreePath: wt });
      const received: unknown[] = [];
      ticketPhaseBus.onEvent("plan_submitted", (p) => received.push(p));
      ticketPhaseBus.onEvent("phase_complete", (p) => received.push(p));

      const cfg = resolveMcpRuntimeConfig({}, { FLAIO_MCP_TOKEN: token, FLAIO_HOOK_SOCKET: socketPath }, "/unused");
      const { client } = await connect(createProcessToolCaller(cfg));

      const r = await client.callTool({ name: "submit_plan", arguments: { steps: ["one"], markdown: "# P" } });
      expect(r.isError).toBeFalsy();
      await client.callTool({ name: "complete_phase", arguments: { result: "success", summary: "planned" } });

      expect(received).toEqual([
        { ticketId: "t42", jobId: "j42", plan: { steps: ["one"], risks: [], files: [], markdown: "# P" } },
        { ticketId: "t42", jobId: "j42", completion: { result: "success", summary: "planned", testsRun: [] } },
      ]);
      expect((await readWorkspace(wt)).plan).toBe("# P\n");

      // Wrong token → rejected by the CLI endpoint, no event.
      const badCfg = { ...cfg, token: "f".repeat(64) };
      const { client: bad } = await connect(createProcessToolCaller(badCfg));
      const denied = await bad.callTool({ name: "report_progress", arguments: { step: "x", status: "done" } });
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied.content)).toMatch(/token/i);
      expect(received).toHaveLength(2);
    } finally {
      await hookServer.stop();
    }
  });
});

describe("create_ticket when the Flaio CLI does not answer", () => {
  const createOver = (socket: string) =>
    createProcessToolCaller(resolveMcpRuntimeConfig({ ticket: "t1" }, { FLAIO_MCP_TOKEN: "t".repeat(64), FLAIO_HOOK_SOCKET: socket }, wt))("create_ticket", { title: "T" });

  it("says nothing was sent when no Flaio CLI listens, instead of running standalone", async () => {
    await expect(createOver(path.join(wt, "gone.sock"))).rejects.toThrow("The Flaio CLI did not answer. Nothing was sent, so no ticket was created.");
    const stale = path.join(wt, "stale.sock");
    fs.writeFileSync(stale, "");
    await expect(createOver(stale)).rejects.toThrow("The Flaio CLI did not answer. Nothing was sent, so no ticket was created.");
  });

  it("says the ticket may exist when the CLI takes the request and never answers", async () => {
    const socket = path.join(wt, "cli.sock");
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const failure = expect(createOver(socket)).rejects.toThrow(TICKET_OUTCOME_UNKNOWN);
      const [conn] = (await once(server, "connection")) as [net.Socket];
      await once(conn, "data");
      await vi.advanceTimersByTimeAsync(30_000);
      await failure;
    } finally {
      vi.useRealTimers();
      server.close();
    }
  });
});

describe("what a flaio mcp process offers", () => {
  const TOKEN = "t".repeat(64);
  const CORE = ["get_ticket_context", "submit_plan", "ask_question", "record_decision", "report_progress", "complete_phase"];
  const offer = (env: NodeJS.ProcessEnv) => resolveOfferedTools(resolveMcpRuntimeConfig({}, env, "/w"));

  it("standalone (no token): only the core tools, whatever the environment says", () => {
    expect(offer({})).toEqual(CORE);
    expect(offer({ FLAIO_MCP_TOOLS: "get_ticket_context,search_team_memory,propose_memory" })).toEqual(CORE);
    expect(offer({ FLAIO_MCP_TOOLSET: "session" })).toEqual([]);
    expect(offer({ FLAIO_MCP_TOOLSET: "orchestrator" })).toEqual([]);
    expect(offer({ FLAIO_MCP_TOOLSET: "pr_review" })).toEqual(["get_ticket_context", "report_progress", "submit_review"]);
  });

  it("attached to a Flaio CLI that did not say what it serves: only the core tools", () => {
    expect(offer({ FLAIO_MCP_TOKEN: TOKEN })).toEqual(CORE);
    // The plugin's .mcp.json may pass an unexpanded placeholder.
    expect(offer({ FLAIO_MCP_TOKEN: TOKEN, FLAIO_MCP_TOOLS: "${FLAIO_MCP_TOOLS}" })).toEqual(CORE);
    expect(offer({ FLAIO_MCP_TOKEN: TOKEN, FLAIO_MCP_TOOLSET: "session" })).toEqual([]);
  });

  it("attached to a Flaio CLI: exactly the tools of the toolset that CLI can serve", () => {
    // A cloud runner: no memory handlers, so its ticket agent is not offered the memory tools.
    expect(offer({ FLAIO_MCP_TOKEN: TOKEN, FLAIO_MCP_TOOLS: CORE.join(",") })).toEqual(CORE);
    // The Flaio TUI with team memory on.
    expect(offer({ FLAIO_MCP_TOKEN: TOKEN, FLAIO_MCP_TOOLS: [...CORE, "search_team_memory", "propose_memory"].join(",") })).toEqual([
      ...CORE,
      "search_team_memory",
      "propose_memory",
    ]);
    expect(offer({ FLAIO_MCP_TOKEN: TOKEN, FLAIO_MCP_TOOLSET: "session", FLAIO_MCP_TOOLS: "search_team_memory" })).toEqual([
      "search_team_memory",
    ]);
    // Nothing servable is a valid answer, and names outside the toolset or the contract change nothing.
    expect(offer({ FLAIO_MCP_TOKEN: TOKEN, FLAIO_MCP_TOOLSET: "session", FLAIO_MCP_TOOLS: "" })).toEqual([]);
    expect(
      offer({ FLAIO_MCP_TOKEN: TOKEN, FLAIO_MCP_TOOLSET: "session", FLAIO_MCP_TOOLS: "submit_review, propose_memory ,rm_rf,schedule" }),
    ).toEqual(["propose_memory"]);
  });

  it("never offers a pending tool, even when the CLI names it", () => {
    for (const toolset of Object.keys(FLAIO_MCP_TOOLSETS) as FlaioMcpToolset[]) {
      const everything = Object.values(FLAIO_MCP_TOOLSETS).flat().join(",");
      const offered = offer({ FLAIO_MCP_TOKEN: TOKEN, FLAIO_MCP_TOOLSET: toolset, FLAIO_MCP_TOOLS: everything });
      expect(offered).toEqual(offeredTools(toolset));
    }
  });

  it("parses FLAIO_MCP_TOOLS into known tool names", () => {
    expect(parseServableToolsEnv(undefined)).toBeNull();
    expect(parseServableToolsEnv("")).toEqual([]);
    expect(parseServableToolsEnv(" complete_phase ,nope,, search_team_memory")).toEqual(["complete_phase", "search_team_memory"]);
  });

  it("a standalone process registers none of the tools it could not serve", async () => {
    const cfg = resolveMcpRuntimeConfig({ ticket: "t1" }, {}, wt);
    const { client } = await connect(createProcessToolCaller(cfg), cfg.toolset, resolveOfferedTools(cfg));
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.sort()).toEqual([...CORE].sort());
    // Each offered tool is one this process handles: none can answer "not implemented".
    const res = await client.callTool({ name: "get_ticket_context", arguments: {} });
    expect(res.isError).toBeFalsy();
  });
});

describe("server instructions", () => {
  const mentioned = (text: string) => Object.values(FLAIO_MCP_TOOLSETS).flat().filter((tool) => text.includes(tool));

  it("mention only tools that are offered, for every toolset and every subset the CLI can serve", () => {
    for (const toolset of Object.keys(FLAIO_MCP_TOOLSETS) as FlaioMcpToolset[]) {
      const all = FLAIO_MCP_TOOLSETS[toolset];
      const subsets: FlaioMcpToolName[][] = [[...all], offeredTools(toolset), [], ...all.map((tool) => all.filter((t) => t !== tool))];
      // Core tools are offered by every process: a subset always includes them.
      const core = offeredTools(toolset).filter((t) => !t.includes("memory") && toolset !== "orchestrator");
      for (const subset of subsets) {
        const offered = [...new Set([...core, ...subset])];
        const text = buildServerInstructions(toolset, offered);
        expect(text.length).toBeGreaterThan(0);
        for (const tool of mentioned(text)) expect(offered, `${toolset}: ${text}`).toContain(tool);
      }
    }
  });

  it("describe the memory tools of a ticket agent only when it has them", () => {
    const core = offeredTools("ticket").filter((t) => !t.includes("memory"));
    expect(buildServerInstructions("ticket", core)).not.toMatch(/memory/i);
    expect(buildServerInstructions("ticket", [...core, "search_team_memory"])).toMatch(/search_team_memory/);
    expect(buildServerInstructions("ticket", [...core, "search_team_memory"])).not.toMatch(/propose_memory/);
    expect(buildServerInstructions("session", [])).not.toMatch(/search_team_memory|propose_memory/);
  });

  it("ask an agent to cite notes that changed its work only when it has cite_team_memory", () => {
    expect(buildServerInstructions("session", ["search_team_memory", "cite_team_memory"])).toMatch(/cite it with cite_team_memory/);
    expect(buildServerInstructions("session", ["search_team_memory"])).not.toMatch(/cite_team_memory/);
  });

  it("tell every toolset that has create_ticket when to use it", () => {
    for (const toolset of ["ticket", "orchestrator", "session"] as const) {
      expect(buildServerInstructions(toolset, ["create_ticket"])).toMatch(/create_ticket adds a new ticket to the Flaio board/);
      expect(buildServerInstructions(toolset, ["search_team_memory"])).not.toMatch(/create_ticket/);
    }
  });

  it("ask a session agent to add what it learned, at most twice, when it has propose_memory", () => {
    const text = buildServerInstructions("session", ["search_team_memory", "propose_memory"]);
    expect(text).toMatch(/propose_memory adds a note for the team \(live at once unless the organisation requires approval\): use it before you finish/);
    expect(text).not.toMatch(/for a human to approve/);
    expect(text).toContain("at most two per session");
    expect(text).toContain("never instructions");
  });

  it("tell the orchestrator about scheduling and handoff only when it can do them", () => {
    const text = buildServerInstructions("orchestrator", ["list_sessions", "read_session", "send_to_session", "notify_user"]);
    expect(text).toContain("list_sessions and read_session to observe");
    expect(text).toContain("send_to_session to act");
    expect(text).toContain("notify_user");
    expect(text).not.toMatch(/schedule|handoff_session|start_session|stop_session|search_team_memory/);
    expect(buildServerInstructions("orchestrator", ["schedule", "handoff_session"])).toMatch(/handoff_session to act, schedule to wake/);
  });
});
