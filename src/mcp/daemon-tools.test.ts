import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { TICKET_NOT_SENT, TICKET_OUTCOME_UNKNOWN } from "../contracts/create-ticket-tool.js";
import { createDaemonToolCaller, DAEMON_UNREACHABLE_MESSAGE, resolveDaemonToolset } from "./daemon-tools.js";

const missingSocket = path.join(os.tmpdir(), `flaio-no-daemon-${process.pid}.sock`);
const cfg = { ticketId: null, daemonSocket: missingSocket, claudePid: 42, worktreePath: path.join(os.tmpdir(), "flaio-no-workspace") };

describe("createDaemonToolCaller", () => {
  it("sends tools the daemon does not serve to the standalone caller", async () => {
    const calls: string[] = [];
    const caller = createDaemonToolCaller(cfg, ["search_team_memory"], async (tool) => {
      calls.push(tool);
      return { ok: tool };
    });
    expect(await caller("get_ticket_context", {})).toEqual({ ok: "get_ticket_context" });
    expect(calls).toEqual(["get_ticket_context"]);
  });

  it("fails a daemon tool with the unreachable message when no daemon listens", async () => {
    const caller = createDaemonToolCaller(cfg, ["search_team_memory"], async () => "standalone");
    await expect(caller("search_team_memory", { query: "x" })).rejects.toThrow(DAEMON_UNREACHABLE_MESSAGE);
  });
});

describe("create_ticket without an answer", () => {
  const createOver = (daemonSocket: string) => createDaemonToolCaller({ ...cfg, daemonSocket }, ["create_ticket"], async () => "standalone")("create_ticket", { title: "T" });

  it("says nothing was sent when no daemon listens", async () => {
    await expect(createOver(missingSocket)).rejects.toThrow(`${DAEMON_UNREACHABLE_MESSAGE}. ${TICKET_NOT_SENT}`);
  });

  it("warns that the ticket may exist when the daemon took the request and hung up", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-dt-"));
    const socket = path.join(dir, "d.sock");
    const server = net.createServer((conn) => conn.once("data", () => conn.destroy()));
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    await expect(createOver(socket)).rejects.toThrow(`did not answer. ${TICKET_OUTCOME_UNKNOWN}`);
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("resolveDaemonToolset", () => {
  const base = { token: null, toolset: "ticket" as const, toolsetExplicit: false, ticketId: null, worktreePath: cfg.worktreePath };

  it("picks the session toolset when the daemon serves memory and no ticket workspace is readable", async () => {
    expect(await resolveDaemonToolset(base, ["search_team_memory"])).toBe("session");
  });

  it("keeps the configured toolset without daemon tools, with a token, or with a bound ticket", async () => {
    expect(await resolveDaemonToolset(base, [])).toBe("ticket");
    expect(await resolveDaemonToolset({ ...base, token: "t" }, ["search_team_memory"])).toBe("ticket");
    expect(await resolveDaemonToolset({ ...base, ticketId: "T-1" }, ["search_team_memory"])).toBe("ticket");
  });
});
