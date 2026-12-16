import { describe, expect, it, vi } from "vitest";
import type { EndedObservedSession } from "./observed-sessions.js";
import { buildObservedSummary, defaultSummarizer, type Summarizer } from "./summary.js";

const ended = (over: Partial<EndedObservedSession> = {}): EndedObservedSession => ({
  sessionId: "obs-1",
  claudeSessionId: "c-1",
  cwd: "/work/app",
  transcriptPath: "/t/c-1.jsonl",
  startedAt: 0,
  endedAt: 10 * 60_000,
  reason: "session_end",
  repo: { orgId: "o", repoFullName: "acme/app", summariesEnabled: true },
  metadata: { model: "claude-opus-5-5", costUsd: 1.5 },
  ...over,
});

function summarizer(worthy = true): Summarizer & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    calls,
    summarizeFromTranscript: vi.fn(async (input) => {
      calls.push(input);
      return { text: "Fixed the login bug.", origin: "agent" as const, fallbackReason: null, prUrl: "https://github.com/acme/app/pull/3" };
    }),
    isSummaryWorthy: () => worthy,
    countCommitsSince: async () => 1,
  };
}

describe("buildObservedSummary", () => {
  it("summarises from the transcript when the org enabled it", async () => {
    const s = summarizer();
    const msg = await buildObservedSummary(ended(), s);
    expect(s.calls[0]).toMatchObject({ transcriptPath: "/t/c-1.jsonl", agentSessionId: "c-1", driver: "claude", repoFullName: "acme/app" });
    expect(msg).toMatchObject({
      type: "cli_session_summary",
      summary: { sessionId: "obs-1", driver: "claude", model: "claude-opus-5-5", cwdBasename: "app", costUsd: 1.5, text: "Fixed the login bug.", textOrigin: "agent" },
    });
  });

  it("respects every gate", async () => {
    expect(await buildObservedSummary(ended({ repo: null }), summarizer())).toBeNull();
    expect(await buildObservedSummary(ended({ repo: { orgId: "o", repoFullName: "a/b", summariesEnabled: false } }), summarizer())).toBeNull();
    expect(await buildObservedSummary(ended({ reason: "shutdown" }), summarizer())).toBeNull();
    expect(await buildObservedSummary(ended({ transcriptPath: null }), summarizer())).toBeNull();
    expect(await buildObservedSummary(ended(), summarizer(false))).toBeNull();
    expect(await buildObservedSummary(ended(), null)).toBeNull();
  });

  it("never throws when the summariser fails", async () => {
    const s = summarizer();
    s.summarizeFromTranscript = async () => {
      throw new Error("boom");
    };
    expect(await buildObservedSummary(ended(), s)).toBeNull();
  });

  it("uses K3's summariser by default", () => {
    expect(defaultSummarizer.isSummaryWorthy({ startedAt: 0, endedAt: 60_000, commitCount: 0 })).toBe(false);
    expect(defaultSummarizer.isSummaryWorthy({ startedAt: 0, endedAt: 60_000, commitCount: 1 })).toBe(true);
  });
});
