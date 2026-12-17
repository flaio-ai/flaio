import { afterEach, describe, expect, it } from "vitest";
import type { SessionAttention } from "../contracts/live-sessions.js";
import type { RelayAnswerAttentionMsg } from "./relay-protocol.js";
import { applyWebAnswer, webAnsweredRecord } from "./web-answer.js";
import { resetTeamStore, teamStore } from "./team/team-store.js";

const question: SessionAttention = { kind: "question", text: "Which DB?", requestId: "r1", createdAt: 1, options: ["Postgres"] };
const msg = (patch: Partial<RelayAnswerAttentionMsg> = {}): RelayAnswerAttentionMsg => ({
  type: "relay_answer_attention",
  sessionId: "s1",
  requestId: "r1",
  answer: { type: "option", option: "Postgres" },
  answeredBy: { uid: "u-ana", name: "Ana" },
  ...patch,
});

afterEach(() => resetTeamStore());

describe("webAnsweredRecord", () => {
  it("labels the session by its folder and names who answered", () => {
    expect(webAnsweredRecord(msg(), question, { cwd: "/home/me/web-app" }, 7)).toMatchObject({
      sessionLabel: "web-app",
      owner: "you",
      question: "Which DB?",
      answer: "Postgres",
      by: "Ana",
      at: 7,
    });
  });

  it("removes escape sequences from the teammate's name and answer", () => {
    const record = webAnsweredRecord(
      msg({ answer: { type: "text", text: "ok\x1b]52;c;QUJD\x07" }, answeredBy: { uid: "u", name: "Mal\x1b[2Jlory" } }),
      question,
      { cwd: "/home/me/web-app" },
      7,
    );
    expect(record.by).toBe("Mallory");
    expect(record.answer).not.toContain("\x1b");
  });

  it("falls back to the session id and 'a teammate' when they are unknown", () => {
    expect(webAnsweredRecord(msg({ answeredBy: { uid: "u", name: null } }), question, undefined, 7)).toMatchObject({
      sessionLabel: "s1",
      by: "a teammate",
    });
  });
});

describe("applyWebAnswer", () => {
  const deps = (ok: boolean, open: SessionAttention[] | undefined = [question]) => ({
    handleAnswer: async () => (ok ? { ok: true as const } : { ok: false as const, error: "read_only" as const }),
    openAttention: () => open,
    findSession: () => ({ cwd: "/w/app" }),
    now: () => 9,
  });

  it("records an applied answer", async () => {
    await applyWebAnswer(msg(), deps(true));
    expect(teamStore.getState().answered).toEqual([expect.objectContaining({ sessionLabel: "app", by: "Ana", at: 9 })]);
  });

  it("records nothing when the answer was refused or the question is unknown", async () => {
    await applyWebAnswer(msg(), deps(false));
    await applyWebAnswer(msg(), deps(true, []));
    expect(teamStore.getState().answered).toEqual([]);
  });
});
