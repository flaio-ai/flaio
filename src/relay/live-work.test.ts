import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { SessionAttention } from "../contracts/live-sessions.js";
import type { AnswerResult } from "../agents/attention/tracker.js";
import type { PlanSession } from "../orchestrator/plan.js";
import { LiveWorkReporter, type AttentionSource } from "./live-work.js";
import type { CliToRelayMsg, RelayAnswerAttentionMsg, ShareMode } from "./relay-protocol.js";

class FakeSession extends EventEmitter implements AttentionSource {
  openAttention: SessionAttention[] = [];
  answerAttention = vi.fn(async (): Promise<AnswerResult> => ({ ok: true }));
}

const question: SessionAttention = { kind: "question", text: "Push?", requestId: "r1", createdAt: 1 };

function setup(opts: { shareMode?: ShareMode; allow?: boolean; allowTeammateTextAnswers?: boolean } = {}) {
  const sent: CliToRelayMsg[] = [];
  const sessions = new Map<string, FakeSession>();
  const list: PlanSession[] = [];
  const reporter = new LiveWorkReporter({
    send: (msg) => sent.push(msg),
    getSession: (id) => sessions.get(id) ?? null,
    listSessions: () => list,
    getOrchestratorSessionId: () => "orch",
    shareMode: () => opts.shareMode ?? "read-write",
    allowAnswer: () => opts.allow ?? true,
    answerPolicy: () => ({ ownUid: "u2", allowTeammateTextAnswers: opts.allowTeammateTextAnswers ?? false }),
  });
  return { reporter, sent, sessions, list };
}

const answerMsg = (patch: Partial<RelayAnswerAttentionMsg> = {}): RelayAnswerAttentionMsg => ({
  type: "relay_answer_attention",
  sessionId: "s1",
  requestId: "r1",
  answer: { type: "text", text: "yes" },
  answeredBy: { uid: "u2", name: "Ana" },
  ...patch,
});

describe("LiveWorkReporter", () => {
  it("sends cli_session_attention on every change and stops after detach", () => {
    const { reporter, sent, sessions } = setup();
    const s = new FakeSession();
    sessions.set("s1", s);
    const detach = reporter.attach("s1", s);
    s.emit("attention", [question]);
    s.emit("attention", []);
    s.emit("attention", [], [{ requestId: "r1", reason: "answered_local", at: 2 }]);
    detach();
    s.emit("attention", [question]);
    expect(sent).toEqual([
      { type: "cli_session_attention", sessionId: "s1", attention: [question] },
      { type: "cli_session_attention", sessionId: "s1", attention: [] },
      { type: "cli_session_attention", sessionId: "s1", attention: [], resolved: [{ requestId: "r1", reason: "answered_local", at: 2 }] },
    ]);
  });

  it("re-sends open attention and the plan after registering", () => {
    const { reporter, sent, sessions, list } = setup();
    const s = new FakeSession();
    s.openAttention = [question];
    sessions.set("s1", s);
    list.push({ id: "orch", status: "running", driverName: "claude", displayName: "O" }, { id: "s1", status: "running", driverName: "claude", displayName: "W", parentSessionId: "orch" });
    reporter.sessionsChanged();
    reporter.afterRegister("s1");
    reporter.afterRegister("orch");
    expect(sent.map((m) => m.type)).toEqual(["cli_orchestrator_plan", "cli_session_attention", "cli_orchestrator_plan"]);
    expect(sent[0]).toMatchObject({ sessionId: "orch", plan: { steps: [{ id: "s1", status: "blocked" }] } });
  });

  it("applies an answer from the web to the session", async () => {
    const { reporter, sessions } = setup();
    const s = new FakeSession();
    sessions.set("s1", s);
    await expect(reporter.handleAnswer(answerMsg())).resolves.toEqual({ ok: true });
    expect(s.answerAttention).toHaveBeenCalledWith("r1", { type: "text", text: "yes" });
  });

  it("refuses answers in read-only mode, when rate limited, or for a gone session", async () => {
    const s = new FakeSession();
    const ro = setup({ shareMode: "read-only" });
    ro.sessions.set("s1", s);
    expect(await ro.reporter.handleAnswer(answerMsg())).toEqual({ ok: false, error: "read_only" });
    const limited = setup({ allow: false });
    limited.sessions.set("s1", s);
    expect(await limited.reporter.handleAnswer(answerMsg())).toEqual({ ok: false, error: "rate_limited" });
    expect(await setup().reporter.handleAnswer(answerMsg())).toEqual({ ok: false, error: "session_gone" });
    expect(s.answerAttention).not.toHaveBeenCalled();
  });

  it("re-sends the open set when an answer is not applied, so the relay's copy stays right", async () => {
    const { reporter, sessions, sent } = setup();
    const s = new FakeSession();
    s.openAttention = [question];
    s.answerAttention.mockResolvedValueOnce({ ok: false, error: "stale" });
    sessions.set("s1", s);
    expect(await reporter.handleAnswer(answerMsg())).toEqual({ ok: false, error: "stale" });
    expect(sent).toEqual([{ type: "cli_session_attention", sessionId: "s1", attention: [question] }]);

    const ro = setup({ shareMode: "read-only" });
    ro.sessions.set("s1", s);
    await ro.reporter.handleAnswer(answerMsg());
    expect(ro.sent).toEqual([{ type: "cli_session_attention", sessionId: "s1", attention: [question] }]);
  });

  it("never throws when the session's answer fails", async () => {
    const { reporter, sessions } = setup();
    const s = new FakeSession();
    s.answerAttention.mockRejectedValueOnce(new Error("boom"));
    sessions.set("s1", s);
    expect(await reporter.handleAnswer(answerMsg())).toEqual({ ok: false, error: "write_failed" });
  });

  describe("answers from teammates", () => {
    const teammate = { uid: "mallory", name: "Mallory" };
    const choice: SessionAttention = { ...question, options: ["Yes", "No"] };
    const approval: SessionAttention = { kind: "approval", text: "Run rm?", requestId: "r1", createdAt: 1 };

    it("refuses a teammate's free text by default and re-sends the open set", async () => {
      const { reporter, sessions, sent } = setup();
      const s = new FakeSession();
      s.openAttention = [question];
      sessions.set("s1", s);
      const result = await reporter.handleAnswer(answerMsg({ answer: { type: "text", text: "!rm -rf ~" }, answeredBy: teammate }));
      expect(result).toEqual({ ok: false, error: "owner_only" });
      expect(s.answerAttention).not.toHaveBeenCalled();
      expect(sent).toEqual([{ type: "cli_session_attention", sessionId: "s1", attention: [question] }]);
    });

    it("types a teammate's free text without a command prefix or control characters when the owner allows it", async () => {
      const { reporter, sessions } = setup({ allowTeammateTextAnswers: true });
      const s = new FakeSession();
      s.openAttention = [question];
      sessions.set("s1", s);
      await reporter.handleAnswer(answerMsg({ answer: { type: "text", text: " /#&!rm\x07 -rf ~" }, answeredBy: teammate }));
      expect(s.answerAttention).toHaveBeenCalledWith("r1", { type: "text", text: "rm -rf ~" });
    });

    it("applies a teammate's offered option, and refuses one that was not offered", async () => {
      const { reporter, sessions } = setup();
      const s = new FakeSession();
      s.openAttention = [choice];
      sessions.set("s1", s);
      expect(await reporter.handleAnswer(answerMsg({ answer: { type: "option", option: "Yes" }, answeredBy: teammate }))).toEqual({ ok: true });
      expect(await reporter.handleAnswer(answerMsg({ answer: { type: "option", option: "!sh" }, answeredBy: teammate }))).toEqual({
        ok: false,
        error: "owner_only",
      });
      expect(s.answerAttention).toHaveBeenCalledTimes(1);
    });

    it("keeps approvals owner-only, even with free text allowed", async () => {
      const { reporter, sessions } = setup({ allowTeammateTextAnswers: true });
      const s = new FakeSession();
      s.openAttention = [approval];
      sessions.set("s1", s);
      expect(await reporter.handleAnswer(answerMsg({ answer: { type: "allow" }, answeredBy: teammate }))).toEqual({ ok: false, error: "owner_only" });
      expect(await reporter.handleAnswer(answerMsg({ answer: { type: "deny", reason: "x" }, answeredBy: teammate }))).toEqual({
        ok: false,
        error: "owner_only",
      });
      expect(s.answerAttention).not.toHaveBeenCalled();
    });

    it("types the owner's own text unchanged", async () => {
      const { reporter, sessions } = setup();
      const s = new FakeSession();
      s.openAttention = [question];
      sessions.set("s1", s);
      await reporter.handleAnswer(answerMsg({ answer: { type: "text", text: "/compact" } }));
      expect(s.answerAttention).toHaveBeenCalledWith("r1", { type: "text", text: "/compact" });
    });
  });
});
