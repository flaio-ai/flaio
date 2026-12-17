import { describe, expect, it } from "vitest";
import type { SessionSummary } from "../contracts/supervisor.js";
import type { SessionState } from "../store/app-store.js";
import { addSummaryText, summaryTextInput, summaryTextLogLine, withSummaryText } from "./session-summary-text.js";

const summary: SessionSummary = {
  sessionId: "s1",
  driver: "claude",
  model: null,
  repoFullName: "acme/app",
  cwdBasename: "app",
  startedAt: 0,
  endedAt: 10 * 60_000,
  durationMs: 10 * 60_000,
  exitCode: 0,
  outcome: "completed",
  startedBy: "user",
};
const session = { id: "s1", cwd: "/w/app", driverName: "claude", modelId: "opus" } as SessionState;
const result = { text: "Did things.", origin: "agent" as const, fallbackReason: null, prUrl: null };

describe("summary text helpers", () => {
  it("builds the transcript input, with empty defaults when the agent identity is unknown", () => {
    expect(summaryTextInput(session, summary, { agentSessionId: "a1", transcriptPath: "/t.jsonl" })).toMatchObject({
      transcriptPath: "/t.jsonl",
      agentSessionId: "a1",
      model: "opus",
      repoFullName: "acme/app",
    });
    expect(summaryTextInput({ ...session, modelId: undefined }, summary, undefined)).toMatchObject({ transcriptPath: "", agentSessionId: null, model: null });
  });

  it("adds the text, and the PR only when there is one", () => {
    expect(withSummaryText(summary, result)).toMatchObject({ text: "Did things.", textOrigin: "agent" });
    expect(withSummaryText(summary, result)).not.toHaveProperty("prUrl");
    expect(withSummaryText(summary, { ...result, prUrl: "https://x/pr/1" }).prUrl).toBe("https://x/pr/1");
  });

  it("logs the origin and the fallback reason when there is one", () => {
    expect(summaryTextLogLine("s1", { origin: "agent", fallbackReason: null })).toBe("relay: summary text for s1 (agent)");
    expect(summaryTextLogLine("s1", { origin: "git", fallbackReason: "timeout" })).toBe("relay: summary text for s1 (git: timeout)");
  });
});

describe("addSummaryText", () => {
  const deps = (commits: number) => ({
    summarize: async () => result,
    countCommits: async () => commits,
    log: () => {},
  });

  it("asks the agent for a session worth it", async () => {
    expect((await addSummaryText(session, summary, undefined, deps(0))).text).toBe("Did things.");
  });

  it("leaves a short session without commits unchanged, and treats a failed commit count as none", async () => {
    const short = { ...summary, endedAt: 1000 };
    expect(await addSummaryText(session, short, undefined, deps(0))).toBe(short);
    const failing = { ...deps(0), countCommits: () => Promise.reject(new Error("no git")) };
    expect(await addSummaryText(session, short, undefined, failing)).toBe(short);
  });

  it("rejects when the agent fails, so the caller sends without text", async () => {
    const failing = { ...deps(1), summarize: () => Promise.reject(new Error("boom")) };
    await expect(addSummaryText(session, summary, undefined, failing)).rejects.toThrow("boom");
  });
});
