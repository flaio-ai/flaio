import { afterEach, describe, expect, it } from "vitest";
import { ANSWERED_LIMIT, applyTeamUpdate, recordAnswered, resetTeamStore, resolvedRecords, setTeamSessions, teamStore, updatedSessions, withPending } from "./team-store.js";
import { needsYouKey } from "./needs-you.js";
import { attention, teamSession } from "./team-fixtures.js";

afterEach(() => resetTeamStore());

describe("team store", () => {
  it("upserts, removes, and stops adding past the limit", () => {
    applyTeamUpdate({ op: "upsert", session: teamSession("a") }, [], 2);
    applyTeamUpdate({ op: "upsert", session: teamSession("b") }, [], 2);
    applyTeamUpdate({ op: "upsert", session: teamSession("c") }, [], 2);
    expect(teamStore.getState().sessions.map((s) => s.sessionId)).toEqual(["a", "b"]);
    applyTeamUpdate({ op: "upsert", session: teamSession("a", { status: "waiting_input" }) }, [], 2);
    expect(teamStore.getState().sessions[0]?.status).toBe("waiting_input");
    applyTeamUpdate({ op: "remove", sessionId: "a" }, [], 2);
    expect(teamStore.getState().sessions.map((s) => s.sessionId)).toEqual(["b"]);
  });

  it("records who resolved a teammate's question", () => {
    setTeamSessions([teamSession("t1", { attention: [attention("r1", { text: "Ship now?" }), attention("r2", { text: "Rename it?" })] })]);
    applyTeamUpdate(
      { op: "upsert", session: teamSession("t1") },
      [
        { requestId: "r1", reason: "answered_local", at: 50 },
        { requestId: "r2", reason: "answered_remote", at: 60 },
      ],
      10,
    );
    const answered = teamStore.getState().answered;
    expect(answered.find((a) => a.question === "Ship now?")).toMatchObject({ by: "Ana Ruiz, in the terminal", owner: "Ana Ruiz", sessionLabel: "web-app" });
    expect(answered.find((a) => a.question === "Rename it?")).toMatchObject({ by: "a teammate" });
  });

  it("keeps your own answer record (who answered) over the relay's resolution", () => {
    setTeamSessions([teamSession("t1", { attention: [attention("r1")] })]);
    recordAnswered({ key: needsYouKey("t1", "r1"), sessionLabel: "web-app", owner: "Ana Ruiz", question: "Which database?", answer: "SQLite", by: "you", at: 1 });
    applyTeamUpdate({ op: "upsert", session: teamSession("t1") }, [{ requestId: "r1", reason: "answered_remote", at: 2 }], 10);
    expect(teamStore.getState().answered).toHaveLength(1);
    expect(teamStore.getState().answered[0]).toMatchObject({ by: "you", answer: "SQLite" });
  });

  it("caps the answered list, newest first, and cuts long text", () => {
    for (let i = 0; i < ANSWERED_LIMIT + 5; i++) {
      recordAnswered({ key: `k${i}`, sessionLabel: "x", owner: "you", question: "q".repeat(500), answer: "a", by: "you", at: i });
    }
    const answered = teamStore.getState().answered;
    expect(answered).toHaveLength(ANSWERED_LIMIT);
    expect(answered[0]?.key).toBe(`k${ANSWERED_LIMIT + 4}`);
    expect(answered[0]?.question.length).toBeLessThanOrEqual(200);
  });

  it("ignores superseded and session_ended resolutions", () => {
    setTeamSessions([teamSession("t1", { attention: [attention("r1")] })]);
    applyTeamUpdate({ op: "remove", sessionId: "t1" }, [{ requestId: "r1", reason: "session_ended", at: 1 }], 10);
    expect(teamStore.getState().answered).toEqual([]);
  });
});

describe("team store helpers", () => {
  it("sets and removes a pending answer on a copy", () => {
    const pending = { a: { state: "sending" as const } };
    expect(withPending(pending, "b", { state: "failed", error: "x" })).toEqual({ a: { state: "sending" }, b: { state: "failed", error: "x" } });
    expect(withPending(pending, "a", null)).toEqual({});
    expect(withPending({}, "missing", null)).toEqual({});
    expect(pending).toEqual({ a: { state: "sending" } });
  });

  it("upserts and removes sessions, refusing a new one past the limit", () => {
    const list = [teamSession("a"), teamSession("b")];
    expect(updatedSessions(list, { op: "upsert", session: teamSession("c") }, 2)).toBeNull();
    expect(updatedSessions(list, { op: "upsert", session: teamSession("a", { status: "x" }) }, 2)?.map((s) => s.status)).toEqual(["x", list[1]?.status]);
    expect(updatedSessions(list, { op: "remove", sessionId: "a" }, 2)?.map((s) => s.sessionId)).toEqual(["b"]);
    expect(updatedSessions([], { op: "remove", sessionId: "a" }, 2)).toEqual([]);
  });

  it("turns resolutions into answered records, skipping recorded, unknown and unattributed ones", () => {
    const before = teamSession("t1", { attention: [attention("r1", { text: "Ship?" }), attention("r2"), attention("r3")] });
    const records = resolvedRecords(
      { answered: [{ key: needsYouKey("t1", "r2"), sessionLabel: "x", owner: "x", question: "x", answer: null, by: "you", at: 1 }], myUid: null },
      before,
      [
        { requestId: "r1", reason: "answered_remote", at: 0 },
        { requestId: "r2", reason: "answered_remote", at: 5 },
        { requestId: "r9", reason: "answered_remote", at: 5 },
        { requestId: "r3", reason: "superseded", at: 5 },
      ],
      99,
    );
    expect(records).toEqual([expect.objectContaining({ key: needsYouKey("t1", "r1"), question: "Ship?", by: "a teammate", at: 99 })]);
    expect(resolvedRecords({ answered: [], myUid: null }, before, [], 1)).toEqual([]);
  });
});
