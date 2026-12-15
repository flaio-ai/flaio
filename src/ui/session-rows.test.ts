import { describe, expect, it } from "vitest";
import type { SessionState } from "../store/app-store.js";
import { orderSessionRows, sessionOriginLabel } from "./session-rows.js";

const s = (id: string, patch: Partial<SessionState> = {}): SessionState => ({
  id,
  driverName: "claude",
  displayName: "Claude Code",
  cwd: `/work/${id}`,
  status: "idle",
  ...patch,
});

describe("orderSessionRows", () => {
  it("puts the orchestrator first with its children under it, keeping store numbers", () => {
    const rows = orderSessionRows([
      s("session-1"),
      s("session-2", { parentSessionId: "session-4", startedBy: "orchestrator" }),
      s("session-3", { startedBy: "job", jobId: "j1" }),
      s("session-4", { isOrchestrator: true }),
      s("session-5", { parentSessionId: "session-4", startedBy: "orchestrator" }),
    ]);
    expect(rows.map((r) => [r.session.id, r.index, r.role])).toEqual([
      ["session-4", 3, "orchestrator"],
      ["session-2", 1, "child"],
      ["session-5", 4, "child"],
      ["session-1", 0, "plain"],
      ["session-3", 2, "job"],
    ]);
  });

  it("marks sessions whose orchestrator is gone", () => {
    const rows = orderSessionRows([s("a", { parentSessionId: "gone" }), s("b", { startedBy: "orchestrator" })]);
    expect(rows.map((r) => r.role)).toEqual(["orphan", "orphan"]);
  });

  it("keeps store order without an orchestrator", () => {
    expect(orderSessionRows([s("a"), s("b")]).map((r) => r.session.id)).toEqual(["a", "b"]);
  });
});

describe("sessionOriginLabel", () => {
  const orch = s("session-2", { isOrchestrator: true });
  const child = s("session-3", { parentSessionId: "session-2", startedBy: "orchestrator" });
  it("describes the orchestrator and its children", () => {
    expect(sessionOriginLabel(orch, [s("session-1"), orch, child])).toBe("◆ 1 session started");
    expect(sessionOriginLabel(child, [s("session-1"), orch, child])).toBe("↳ started by the orchestrator (2)");
    expect(sessionOriginLabel(child, [child])).toBe("↳ started by an orchestrator that has ended");
  });
  it("describes job sessions and leaves user sessions alone", () => {
    expect(sessionOriginLabel(s("j", { startedBy: "job", jobId: "x", ticketId: "t1" }), [])).toBe("» job for ticket t1");
    expect(sessionOriginLabel(s("u"), [])).toBeNull();
  });
});
