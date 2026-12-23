import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StartSessionInput } from "../../contracts/mcp-tools.js";
import type { ToolContext } from "../../mcp/tool-handlers.js";
import type { SessionState } from "../../store/app-store.js";
import { ActivityLog } from "../activity-log.js";
import { createOrchestratorTools, OrchestratorRefusal } from "../tools.js";
import { block, deskRig, jobMsg, ORCH, type DeskRig } from "./__tests__/desk-rig.js";

const ctx: ToolContext = { ticketId: null, jobId: null, sessionId: ORCH, worktreePath: "/orch", toolset: "orchestrator" };

let tmp: string;
let rig: DeskRig;
let log: ActivityLog;
let config: { enabled: boolean; driver: string; allowedDirs: string[]; wakeOn: string[]; dailyWakeLimit: number };
let states: SessionState[];
let started: Set<string>;
let desk: DeskRig["desk"] | null;

const start = (input: Record<string, unknown>) =>
  createOrchestratorTools({
    getConfig: () => config,
    getOrchestratorSessionId: () => ORCH,
    listSessions: () => states,
    getSession: () => null,
    createSession: () => null,
    closeSession: () => {},
    getDriver: (name) => ({ name, checkInstalled: async () => true }),
    getTicketId: () => undefined,
    lastActivityAt: () => null,
    expectExit: () => {},
    notify: async () => {},
    boardTickets: () => desk,
    log,
    started,
  }).start_session(ctx, StartSessionInput.parse(input));

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "flaio-start-"));
  rig = deskRig();
  desk = rig.desk;
  log = new ActivityLog({ filePath: null });
  config = { enabled: true, driver: "claude", allowedDirs: [], wakeOn: [], dailyWakeLimit: 50 };
  states = [];
  started = new Set();
  await rig.desk.take(jobMsg(tmp, { handoff: block(), ticket: { key: "PAY-12" } }));
});

afterEach(async () => {
  rig.dispose();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("start_session with a ticketId", () => {
  it("starts the ticket's session outside allowedDirs, to implement unless told otherwise", async () => {
    await expect(start({ ticketId: "t1" })).resolves.toEqual({ sessionId: "session-1" });
    expect(rig.claims().at(-1)?.handoff).toEqual({ outcome: "started", mode: "implement" });
    expect(log.entries().at(-1)).toMatchObject({ outcome: "ok", detail: "session-1 ticket PAY-12 (implement)" });
  });

  it("passes the mode and the orchestrator's note, without control characters", async () => {
    await start({ ticketId: "t1", mode: "plan", prompt: "- look at\x1b the tests\n" });
    expect(rig.claims().at(-1)?.handoff).toEqual({ outcome: "started", mode: "plan" });
    expect(rig.sessions[0]?.spawned?.prompt).toMatch(/Note from the orchestrator:\n- look at the tests$/);
  });

  const refused = async (input: Record<string, unknown>, message: RegExp) => {
    const attempt = start(input);
    await expect(attempt).rejects.toThrow(OrchestratorRefusal);
    await expect(attempt).rejects.toThrow(message);
    expect(log.entries().at(-1)).toMatchObject({ action: "start_session", outcome: "refused" });
    expect(rig.sessions).toEqual([]);
  };

  it("is refused for a ticket that is not waiting, or was already started", async () => {
    await refused({ ticketId: "t404" }, /no ticket with that id is waiting for you/);
    desk = null;
    await refused({ ticketId: "t1" }, /no ticket with that id is waiting for you/);
    desk = rig.desk;
    await start({ ticketId: "t1" });
    await expect(start({ ticketId: "t1" })).rejects.toThrow(/started already or withdrawn/);
    expect(rig.sessions).toHaveLength(1);
  });

  it.each([{ driver: "codex" }, { cwd: "/etc" }, { model: "m" }])("is refused with %j, which the job names", async (extra) => {
    await refused({ ticketId: "t1", ...extra }, /names the directory, agent and model/);
    expect(rig.desk.heldTicket("t1")).not.toBeNull();
  });

  it("is refused when the orchestrator is disabled", async () => {
    config.enabled = false;
    await refused({ ticketId: "t1" }, /disabled/);
  });

  it("is refused at the session cap, and the ticket stays held", async () => {
    states = [1, 2, 3, 4].map((n) => ({ id: `s${n}`, driverName: "claude", displayName: "C", cwd: "/w", status: "running" }));
    started = new Set(states.map((s) => s.id));
    await refused({ ticketId: "t1" }, /limit 4/);
    expect(rig.desk.activeJobIds()).toEqual(["job1"]);
    states = states.slice(1);
    await expect(start({ ticketId: "t1" })).resolves.toEqual({ sessionId: "session-1" });
  });

  it("counts sessions that are still being set up towards the cap", async () => {
    const ids = ["t2", "t3", "t4", "t5"];
    await Promise.all(ids.map((id) => rig.desk.take(jobMsg(tmp, { id: `job-${id}`, handoff: block(), ticket: { id } }))));
    const outcomes = await Promise.allSettled(["t1", ...ids].map((ticketId) => start({ ticketId })));
    expect(outcomes.map((o) => o.status)).toEqual(["fulfilled", "fulfilled", "fulfilled", "fulfilled", "rejected"]);
    expect(rig.desk.heldTicket("t5")).not.toBeNull();
  });
});

describe("start_session without a ticketId", () => {
  it("still needs a driver and a directory, inside allowedDirs", async () => {
    await expect(start({ driver: "claude" })).rejects.toThrow(/driver and cwd are required/);
    await expect(start({ cwd: tmp })).rejects.toThrow(/driver and cwd are required/);
    await expect(start({ driver: "claude", cwd: tmp, mode: "plan" })).rejects.toThrow(/mode is only for a ticket/);
    config.allowedDirs = [path.join(tmp, "elsewhere")];
    await expect(start({ driver: "claude", cwd: tmp })).rejects.toThrow(/outside orchestrator\.allowedDirs/);
  });
});
