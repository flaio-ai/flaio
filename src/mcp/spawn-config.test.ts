import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { buildMcpConfigJson, disposeMcpSpawnConfig, getMcpSpawnConfig, nodeInvocation, type McpSpawnConfig } from "./spawn-config.js";
import { _clearMcpSessions, resolveMcpSession } from "./session-registry.js";
import { _clearToolHandlers, registerToolHandler } from "./tool-registry.js";

const created: McpSpawnConfig[] = [];

afterEach(() => {
  for (const c of created.splice(0)) disposeMcpSpawnConfig(c);
  _clearMcpSessions();
  _clearToolHandlers();
});

const CORE_TICKET_TOOLS = "get_ticket_context,submit_plan,ask_question,record_decision,report_progress,complete_phase";
const toolsEnv = (cfg: McpSpawnConfig): string =>
  JSON.parse(fs.readFileSync(cfg.mcpConfigPath, "utf-8")).mcpServers.flaio.env.FLAIO_MCP_TOOLS as string;

describe("getMcpSpawnConfig", () => {
  it("writes a Claude Code --mcp-config file pointing at `flaio mcp` with the session token", () => {
    const cfg = getMcpSpawnConfig("ticket-1", "job-1", {
      worktreePath: "/repo/wt",
      socketPath: "/tmp/x.sock",
      nodePath: "/usr/bin/node",
      cliEntry: "/opt/flaio/dist/cli.js",
    });
    created.push(cfg);

    const json = JSON.parse(fs.readFileSync(cfg.mcpConfigPath, "utf-8"));
    expect(json).toEqual({
      mcpServers: {
        flaio: {
          command: "/usr/bin/node",
          args: ["/opt/flaio/dist/cli.js", "mcp", "--ticket", "ticket-1", "--job", "job-1"],
          env: {
            FLAIO_MCP_TOKEN: cfg.token,
            FLAIO_HOOK_SOCKET: "/tmp/x.sock",
            FLAIO_TICKET_ID: "ticket-1",
            FLAIO_JOB_ID: "job-1",
            FLAIO_TICKET_WORKTREE: "/repo/wt",
            // No handler for the other ticket tools is attached in this process: only the six loop tools.
            FLAIO_MCP_TOOLS: "get_ticket_context,submit_plan,ask_question,record_decision,report_progress,complete_phase",
          },
        },
      },
    });
    expect(fs.statSync(cfg.mcpConfigPath).mode & 0o077).toBe(0);
    expect(resolveMcpSession(cfg.token)).toMatchObject({ ticketId: "ticket-1", jobId: "job-1", worktreePath: "/repo/wt" });
    expect(cfg.env).toEqual({
      FLAIO_TICKET_ID: "ticket-1",
      FLAIO_JOB_ID: "job-1",
      FLAIO_TICKET_WORKTREE: "/repo/wt",
      FLAIO_MCP_TOKEN: cfg.token,
      FLAIO_HOOK_SOCKET: "/tmp/x.sock",
      FLAIO_MCP_TOOLS: "get_ticket_context,submit_plan,ask_question,record_decision,report_progress,complete_phase",
    });
  });

  it("writes a --settings file with the Stop hook", () => {
    const cfg = getMcpSpawnConfig("t", null);
    created.push(cfg);
    const settings = JSON.parse(fs.readFileSync(cfg.settingsPath, "utf-8"));
    const cmd: string = settings.hooks.Stop[0].hooks[0].command;
    expect(settings.hooks.Stop[0].hooks[0].type).toBe("command");
    expect(cmd).toMatch(/stop-hook\.(ts|js)'$/);
    expect(settings.hooks.Stop[0].matcher).toBeUndefined();
  });

  it("pull request sessions: toolset, permission rules, no Stop hook, token kept out of the agent env", () => {
    const cfg = getMcpSpawnConfig("rev-1", "job-9", {
      worktreePath: "/repo/.flaio/worktrees/pr-x",
      socketPath: "/tmp/x.sock",
      nodePath: "/usr/bin/node",
      cliEntry: "/opt/flaio/dist/cli.js",
      toolset: "pr_review",
      permissions: { allow: ["Read", "mcp__flaio__submit_review"], deny: ["Bash"] },
      stopHook: false,
      tokenInAgentEnv: false,
    });
    created.push(cfg);
    const json = JSON.parse(fs.readFileSync(cfg.mcpConfigPath, "utf-8"));
    expect(json.mcpServers.flaio.env).toMatchObject({ FLAIO_MCP_TOOLSET: "pr_review", FLAIO_MCP_TOKEN: cfg.token });
    const settings = JSON.parse(fs.readFileSync(cfg.settingsPath, "utf-8"));
    expect(settings).toEqual({ permissions: { allow: ["Read", "mcp__flaio__submit_review"], deny: ["Bash"] } });
    expect(cfg.env).not.toHaveProperty("FLAIO_MCP_TOKEN");
    expect(cfg.env).toMatchObject({ FLAIO_TICKET_ID: "rev-1", FLAIO_JOB_ID: "job-9" });
    expect(resolveMcpSession(cfg.token)).toMatchObject({ ticketId: "rev-1", toolset: "pr_review" });
  });

  it("names the tools this process can serve: a tool without a handler here is never offered", () => {
    // A process with no handler attached (the cloud runner, tests): the ticket loop tools only.
    const bare = getMcpSpawnConfig("t", "j1");
    created.push(bare);
    expect(toolsEnv(bare)).toBe(CORE_TICKET_TOOLS);
    expect(bare.env.FLAIO_MCP_TOOLS).toBe(CORE_TICKET_TOOLS);

    // The Flaio CLI with team memory attached: its ticket agents get the memory tools too.
    let memoryOn = true;
    registerToolHandler("search_team_memory", async () => ({ entries: [] }), { isAvailable: () => memoryOn });
    registerToolHandler("propose_memory", async () => ({ proposalId: "p1" }), { isAvailable: () => memoryOn });
    const withMemory = getMcpSpawnConfig("t", "j2");
    created.push(withMemory);
    expect(toolsEnv(withMemory)).toBe(`${CORE_TICKET_TOOLS},search_team_memory,propose_memory`);
    expect(withMemory.env.FLAIO_MCP_TOOLS).toBe(toolsEnv(withMemory));

    // Attached but switched off: not offered to sessions started from now on.
    memoryOn = false;
    const memoryOff = getMcpSpawnConfig("t", "j3");
    created.push(memoryOff);
    expect(toolsEnv(memoryOff)).toBe(CORE_TICKET_TOOLS);
  });

  it("pull request sessions are never offered a tool outside their toolset, and the list stays out of the agent env with the token", () => {
    registerToolHandler("search_team_memory", async () => ({ entries: [] }));
    const cfg = getMcpSpawnConfig("rev-1", "job-9", { toolset: "pr_review", stopHook: false, tokenInAgentEnv: false });
    created.push(cfg);
    expect(toolsEnv(cfg)).toBe("get_ticket_context,report_progress,submit_review");
    expect(cfg.env).not.toHaveProperty("FLAIO_MCP_TOOLS");
  });

  it("omits --job when there is no job and uses fresh tokens", () => {
    const a = getMcpSpawnConfig("t", null);
    const b = getMcpSpawnConfig("t", null);
    created.push(a, b);
    expect(a.token).not.toBe(b.token);
    const json = JSON.parse(fs.readFileSync(a.mcpConfigPath, "utf-8"));
    expect(json.mcpServers.flaio.args.slice(-3)).toEqual(["mcp", "--ticket", "t"]);
    expect(json.mcpServers.flaio.env.FLAIO_JOB_ID).toBeUndefined();
  });

  it("dispose revokes the token and removes the files", () => {
    const cfg = getMcpSpawnConfig("t", "j");
    disposeMcpSpawnConfig(cfg);
    expect(resolveMcpSession(cfg.token)).toBeNull();
    expect(fs.existsSync(cfg.dir)).toBe(false);
  });

  it("runs TypeScript entries through the tsx loader", () => {
    const inv = nodeInvocation("/src/cli.tsx", "/node");
    expect(inv.command).toBe("/node");
    expect(inv.args[0]).toBe("--import");
    expect(inv.args[1]).toMatch(/tsx/);
    expect(inv.args[2]).toBe("/src/cli.tsx");
    expect(nodeInvocation("/dist/cli.js", "/node")).toEqual({ command: "/node", args: ["/dist/cli.js"] });
  });

  it("buildMcpConfigJson is deterministic for a given token", () => {
    const j = buildMcpConfigJson("t", "j", "tok", { nodePath: "n", cliEntry: "c.js", socketPath: "s" });
    expect(j.mcpServers.flaio.env.FLAIO_MCP_TOKEN).toBe("tok");
  });
});
