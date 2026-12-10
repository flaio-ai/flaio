import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FLAIO_MCP_PENDING_TOOLS, FLAIO_MCP_TOOLSETS } from "../contracts/mcp-tools.js";
import { TicketPhaseBus } from "../contracts/ticket-phase-bus.js";
import { handleMcpToolCall } from "./bridge.js";
import {
  _clearMcpSessions,
  claimReviewSubmission,
  isTicketMcpSession,
  registerMcpSession,
  resolveMcpSession,
  revokeMcpSessionsForSession,
  revokeMcpSessionsForTicket,
  updateMcpSession,
} from "./session-registry.js";
import { createProcessToolCaller, resolveMcpRuntimeConfig, resolveOfferedTools, TOOL_DESCRIPTIONS } from "./server.js";
import { disposeMcpSpawnConfig, getMcpSpawnConfig, getSessionMcpSpawnConfig, type McpSpawnConfig } from "./spawn-config.js";
import { handleToolCall, NoTicketBoundError, ToolNotAllowedError, ToolNotImplementedError } from "./tool-handlers.js";
import { _clearToolHandlers, canServeTool, registerToolHandler, servableTools } from "./tool-registry.js";

let wt: string;
const created: McpSpawnConfig[] = [];

beforeEach(() => {
  wt = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-mcp-session-test-"));
  _clearMcpSessions();
  _clearToolHandlers();
});

afterEach(() => {
  for (const c of created.splice(0)) disposeMcpSpawnConfig(c);
  fs.rmSync(wt, { recursive: true, force: true });
  _clearToolHandlers();
});

describe("MCP sessions without a ticket", () => {
  it("binds a token to a Flaio session and a toolset", () => {
    const token = registerMcpSession({ ticketId: null, jobId: null, sessionId: "s1", toolset: "orchestrator", worktreePath: null });
    const binding = resolveMcpSession(token);
    expect(binding).toMatchObject({ ticketId: null, jobId: null, sessionId: "s1", toolset: "orchestrator" });
    expect(binding && isTicketMcpSession(binding)).toBe(false);

    const ticketToken = registerMcpSession({ ticketId: "t1", jobId: null, worktreePath: wt });
    const ticketBinding = resolveMcpSession(ticketToken);
    expect(ticketBinding && isTicketMcpSession(ticketBinding)).toBe(true);
  });

  it("keeps the identity of a session binding when it is updated", () => {
    const token = registerMcpSession({ ticketId: null, jobId: null, sessionId: "s1", toolset: "session", worktreePath: null });
    expect(updateMcpSession(token, { jobId: "j9", worktreePath: wt, sessionId: "other" })).toBe(true);
    expect(resolveMcpSession(token)).toMatchObject({ ticketId: null, jobId: null, sessionId: "s1", worktreePath: wt });
    expect(updateMcpSession("f".repeat(64), { worktreePath: wt })).toBe(false);
    // No review to claim on a session without a ticket.
    expect(claimReviewSubmission(token)).toBe(false);
  });

  it("revokes by session without touching ticket tokens, and the other way round", () => {
    const a = registerMcpSession({ ticketId: null, jobId: null, sessionId: "s1", toolset: "session", worktreePath: null });
    const b = registerMcpSession({ ticketId: null, jobId: null, sessionId: "s2", toolset: "session", worktreePath: null });
    const t = registerMcpSession({ ticketId: "s1", jobId: null, worktreePath: wt });
    revokeMcpSessionsForSession("s1");
    expect(resolveMcpSession(a)).toBeNull();
    expect(resolveMcpSession(b)).not.toBeNull();
    expect(resolveMcpSession(t)).not.toBeNull();
    revokeMcpSessionsForTicket("s1");
    expect(resolveMcpSession(t)).toBeNull();
    expect(resolveMcpSession(b)).not.toBeNull();
  });

  it("getSessionMcpSpawnConfig writes an mcp.json with the toolset and keeps the token out of the agent env", () => {
    const cfg = getSessionMcpSpawnConfig("sess/1", "orchestrator", {
      cwd: "/repo",
      socketPath: "/tmp/x.sock",
      nodePath: "/usr/bin/node",
      cliEntry: "/opt/flaio/dist/cli.js",
    });
    created.push(cfg);
    expect(JSON.parse(fs.readFileSync(cfg.mcpConfigPath, "utf-8"))).toEqual({
      mcpServers: {
        flaio: {
          command: "/usr/bin/node",
          args: ["/opt/flaio/dist/cli.js", "mcp"],
          env: {
            FLAIO_MCP_TOKEN: cfg.token,
            FLAIO_HOOK_SOCKET: "/tmp/x.sock",
            FLAIO_MCP_TOOLSET: "orchestrator",
            FLAIO_SESSION_ID: "sess/1",
            // Nothing is attached in this process: there is no orchestrator tool it could serve.
            FLAIO_MCP_TOOLS: "",
          },
        },
      },
    });
    expect(fs.statSync(cfg.mcpConfigPath).mode & 0o077).toBe(0);
    expect(JSON.parse(fs.readFileSync(cfg.settingsPath, "utf-8"))).toEqual({});
    expect(cfg.env).toEqual({});
    expect(resolveMcpSession(cfg.token)).toMatchObject({ ticketId: null, sessionId: "sess/1", toolset: "orchestrator", worktreePath: "/repo" });

    disposeMcpSpawnConfig(cfg);
    expect(resolveMcpSession(cfg.token)).toBeNull();
    expect(fs.existsSync(cfg.dir)).toBe(false);
  });

  it("getMcpSpawnConfig refuses a toolset that has no ticket", () => {
    expect(() => getMcpSpawnConfig("t1", null, { toolset: "orchestrator" })).toThrow(/no ticket/);
    expect(() => getMcpSpawnConfig("t1", null, { toolset: "session" })).toThrow(/no ticket/);
  });

  it("the MCP process reads the new toolsets from FLAIO_MCP_TOOLSET", () => {
    expect(resolveMcpRuntimeConfig({}, { FLAIO_MCP_TOOLSET: "orchestrator" }, "/w").toolset).toBe("orchestrator");
    expect(resolveMcpRuntimeConfig({}, { FLAIO_MCP_TOOLSET: "session" }, "/w").toolset).toBe("session");
  });

  it("describes every tool of every toolset", () => {
    for (const tools of Object.values(FLAIO_MCP_TOOLSETS)) {
      for (const tool of tools) expect(TOOL_DESCRIPTIONS[tool]).toBeTruthy();
    }
  });
});

describe("tools handled outside src/mcp", () => {
  const sessionCtx = { ticketId: null, jobId: null, sessionId: "s1", worktreePath: "/repo", toolset: "orchestrator" as const };

  it("fails with a clear error while a tool has no handler", async () => {
    for (const tool of FLAIO_MCP_PENDING_TOOLS) {
      const ctx = { ...sessionCtx, toolset: tool.includes("memory") ? ("session" as const) : ("orchestrator" as const) };
      const input = {
        sessionId: "s2",
        text: "hi",
        driver: "claude",
        cwd: "/repo",
        when: "0 9 * * *",
        instruction: "Check",
        scheduleId: "sch1",
        message: "m",
        query: "q",
        title: "T",
        body: "B",
      };
      await expect(handleToolCall(ctx, tool, input)).rejects.toThrow(ToolNotImplementedError);
      await expect(handleToolCall(ctx, tool, input)).rejects.toThrow(`The ${tool} tool is not implemented`);
    }
  });

  it("dispatches to the registered handler with validated input and checks its output", async () => {
    const seen: unknown[] = [];
    const off = registerToolHandler("read_session", async (ctx, input) => {
      seen.push({ ctx, input });
      return { sessionId: input.sessionId, lines: ["$ npm test"], truncated: false };
    });
    await expect(handleToolCall(sessionCtx, "read_session", { sessionId: "s2" })).resolves.toEqual({
      sessionId: "s2",
      lines: ["$ npm test"],
      truncated: false,
    });
    expect(seen).toEqual([{ ctx: sessionCtx, input: { sessionId: "s2", maxLines: 100 } }]);

    // Invalid input never reaches the handler.
    await expect(handleToolCall(sessionCtx, "read_session", { sessionId: "s2", maxLines: 9999 })).rejects.toThrow(/Invalid input/);
    expect(seen).toHaveLength(1);

    off();
    await expect(handleToolCall(sessionCtx, "read_session", { sessionId: "s2" })).rejects.toThrow(ToolNotImplementedError);
  });

  it("rejects a handler result that does not match the tool's output schema", async () => {
    // @ts-expect-error the contract requires `lines` and `truncated`
    registerToolHandler("read_session", async (_ctx, input) => ({ sessionId: input.sessionId }));
    await expect(handleToolCall(sessionCtx, "read_session", { sessionId: "s2" })).rejects.toThrow();
  });

  it("allows one handler per tool", () => {
    const off = registerToolHandler("stop_session", async () => ({ ok: true as const }));
    expect(() => registerToolHandler("stop_session", async () => ({ ok: true as const }))).toThrow(/already registered/);
    off();
    // A stale detach does not remove a newer handler.
    const off2 = registerToolHandler("stop_session", async () => ({ ok: true as const }));
    off();
    expect(() => registerToolHandler("stop_session", async () => ({ ok: true as const }))).toThrow(/already registered/);
    off2();
  });

  it("enforces the toolset before anything else", async () => {
    registerToolHandler("list_sessions", async () => ({ sessions: [] }));
    await expect(handleToolCall({ ...sessionCtx, toolset: "session" }, "list_sessions", {})).rejects.toThrow(ToolNotAllowedError);
    await expect(handleToolCall({ ...sessionCtx, ticketId: "t1", toolset: "ticket" }, "list_sessions", {})).rejects.toThrow(
      ToolNotAllowedError,
    );
    await expect(handleToolCall(sessionCtx, "submit_plan", { steps: ["a"], markdown: "m" })).rejects.toThrow(ToolNotAllowedError);
  });

  it("refuses a ticket tool when the session has no ticket", async () => {
    await expect(
      handleToolCall({ ticketId: null, jobId: null, worktreePath: wt, toolset: "ticket" }, "get_ticket_context", {}),
    ).rejects.toThrow(NoTicketBoundError);
    expect(fs.existsSync(path.join(wt, ".flaio"))).toBe(false);
  });

  it("the bridge authorises by token and toolset and passes the session id to the handler", async () => {
    const bus = new TicketPhaseBus();
    const token = registerMcpSession({ ticketId: null, jobId: null, sessionId: "s1", toolset: "session", worktreePath: null });

    // No handler yet.
    const pending = await handleMcpToolCall({ token, tool: "search_team_memory", input: { query: "deploy" }, cwd: "/repo" }, bus);
    expect(pending).toMatchObject({ ok: false, code: "not_implemented" });

    const seen: unknown[] = [];
    registerToolHandler("search_team_memory", async (ctx, input) => {
      seen.push({ ctx, input });
      return { entries: [{ id: "m1", title: "T", body: "B", scope: "repo", updatedAt: 1 }] };
    });
    const ok = await handleMcpToolCall({ token, tool: "search_team_memory", input: { query: "deploy" }, cwd: "/repo" }, bus);
    expect(ok).toEqual({ ok: true, result: { entries: [{ id: "m1", title: "T", body: "B", scope: "repo", updatedAt: 1 }] } });
    expect(seen).toEqual([
      {
        ctx: { ticketId: null, jobId: null, sessionId: "s1", worktreePath: "/repo", toolset: "session" },
        input: { query: "deploy", limit: 5 },
      },
    ]);

    // A plain session never reaches the orchestrator or ticket tools.
    registerToolHandler("stop_session", async () => ({ ok: true as const }));
    expect(await handleMcpToolCall({ token, tool: "stop_session", input: { sessionId: "s2" }, cwd: "/repo" }, bus)).toMatchObject({
      ok: false,
      code: "unknown_tool",
    });
    expect(await handleMcpToolCall({ token, tool: "get_ticket_context", input: {}, cwd: "/repo" }, bus)).toMatchObject({
      ok: false,
      code: "unknown_tool",
    });
    const bad = await handleMcpToolCall({ token, tool: "search_team_memory", input: { query: "" }, cwd: "/repo" }, bus);
    expect(bad).toMatchObject({ ok: false, code: "invalid_input" });
    expect(await handleMcpToolCall({ token: "f".repeat(64), tool: "search_team_memory", input: { query: "x" } }, bus)).toMatchObject({
      ok: false,
      code: "unauthorized",
    });
  });

  it("standalone (no Flaio CLI): a session toolset needs no ticket and reports the tool as not implemented", async () => {
    const cfg = resolveMcpRuntimeConfig({}, { FLAIO_MCP_TOOLSET: "session" }, wt);
    const call = createProcessToolCaller(cfg);
    await expect(call("search_team_memory", { query: "deploy" })).rejects.toThrow(/not implemented/);
    await expect(call("search_team_memory", { query: "deploy" })).rejects.not.toThrow(/No Flaio ticket/);
    // Which is why the standalone process does not offer it in the first place.
    expect(resolveOfferedTools(cfg)).toEqual([]);
  });

  it("the session's MCP config names the tools whose handlers are attached and available", () => {
    const tools = (cfg: McpSpawnConfig) =>
      JSON.parse(fs.readFileSync(cfg.mcpConfigPath, "utf-8")).mcpServers.flaio.env.FLAIO_MCP_TOOLS as string;

    registerToolHandler("search_team_memory", async () => ({ entries: [] }));
    const searchOnly = getSessionMcpSpawnConfig("s1", "session", { cwd: wt });
    created.push(searchOnly);
    expect(tools(searchOnly)).toBe("search_team_memory");

    registerToolHandler("handoff_session", async () => ({ sessionId: "s9" }));
    registerToolHandler("propose_memory", async () => ({ proposalId: "p1" }), { isAvailable: () => false });
    const orchestrator = getSessionMcpSpawnConfig("s2", "orchestrator", { cwd: wt });
    created.push(orchestrator);
    expect(tools(orchestrator)).toBe("handoff_session,search_team_memory");
    expect(canServeTool("propose_memory")).toBe(false);
    expect(canServeTool("search_team_memory")).toBe(true);
    expect(canServeTool("complete_phase")).toBe(true);
    expect(servableTools("session")).toEqual(["search_team_memory"]);
  });

  it("a handler whose availability check throws counts as unavailable", () => {
    registerToolHandler("search_team_memory", async () => ({ entries: [] }), {
      isAvailable: () => {
        throw new Error("settings not loaded");
      },
    });
    expect(canServeTool("search_team_memory")).toBe(false);
  });
});
