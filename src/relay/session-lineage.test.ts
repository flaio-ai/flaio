import { describe, expect, it } from "vitest";
import { lineageKey, sessionKindOf, sessionLineage, type LineageSession } from "./session-lineage.js";
import { effectiveSessionKind, isSessionKind } from "../contracts/session-lineage.js";

const s = (patch: Partial<LineageSession> = {}): LineageSession => ({
  id: "session-2",
  driverName: "claude",
  displayName: "Claude Code",
  ...patch,
});

describe("sessionLineage", () => {
  it("marks the orchestrator and labels it", () => {
    expect(sessionLineage(s({ isOrchestrator: true, displayName: "Orchestrator (Claude Code)" }), { runnerId: "r1", driverDisplayName: "Claude Code" })).toEqual({
      kind: "orchestrator",
      driver: "claude",
      agentLabel: "Claude Code · orchestrator",
      runnerId: "r1",
    });
  });

  it("links a session the orchestrator started to it, with its ticket", () => {
    expect(
      sessionLineage(s({ startedBy: "orchestrator", parentSessionId: "session-1" }), { runnerId: "r1", trackedTicketId: "t9", driverDisplayName: "Claude Code" }),
    ).toEqual({
      kind: "worker",
      parentSessionId: "session-1",
      ticketId: "t9",
      driver: "claude",
      agentLabel: "Claude Code · worker",
      runnerId: "r1",
    });
  });

  it("marks job sessions as workers with their job and ticket", () => {
    const lineage = sessionLineage(s({ startedBy: "job", jobId: "job-1", ticketId: "t1" }), { runnerId: null, trackedTicketId: "other" });
    expect(lineage).toMatchObject({ kind: "worker", jobId: "job-1", ticketId: "t1" });
    expect(lineage.runnerId).toBeUndefined();
  });

  it("leaves the user's own sessions interactive", () => {
    expect(sessionLineage(s(), { runnerId: "r1" })).toMatchObject({ kind: "interactive", agentLabel: "Claude Code" });
  });

  it("never sends a self-parent, an orchestrator parent or oversized ids", () => {
    expect(sessionLineage(s({ parentSessionId: "session-2" }), { runnerId: null }).parentSessionId).toBeUndefined();
    expect(sessionLineage(s({ isOrchestrator: true, parentSessionId: "x" }), { runnerId: null }).parentSessionId).toBeUndefined();
    expect(sessionLineage(s({ jobId: "j".repeat(200) }), { runnerId: null }).jobId).toBeUndefined();
  });
});

describe("lineageKey", () => {
  it("changes when the session becomes the orchestrator or learns its parent", () => {
    const before = lineageKey(sessionLineage(s(), { runnerId: "r1" }));
    expect(lineageKey(sessionLineage(s(), { runnerId: "r1" }))).toBe(before);
    expect(lineageKey(sessionLineage(s({ isOrchestrator: true }), { runnerId: "r1" }))).not.toBe(before);
    expect(lineageKey(sessionLineage(s({ parentSessionId: "session-1" }), { runnerId: "r1" }))).not.toBe(before);
  });
});

describe("kinds", () => {
  it("derives kinds the same way as the platform", () => {
    expect(sessionKindOf(s({ startedBy: "orchestrator" }))).toBe("worker");
    expect(sessionKindOf(s({ startedBy: "schedule" }))).toBe("interactive");
    expect(effectiveSessionKind({ jobId: "j" })).toBe("worker");
    expect(effectiveSessionKind({})).toBe("interactive");
    expect(isSessionKind("orchestrator")).toBe(true);
    expect(isSessionKind("boss")).toBe(false);
  });
});
