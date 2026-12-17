import { describe, expect, it, vi } from "vitest";
import type { SessionSummary } from "../contracts/supervisor.js";
import type { SessionState } from "../store/app-store.js";
import type { OrgRepoSettings } from "./relay-store.js";
import { SummaryTextQueue, type SummaryTextQueueDeps } from "./summary-text-queue.js";

const org = (enabled?: boolean) => ({ repoFullName: "acme/app", settings: {}, enforced: {}, sessionSummariesEnabled: enabled }) as OrgRepoSettings;

const deps = (patch: Partial<SummaryTextQueueDeps> = {}): SummaryTextQueueDeps => ({
  getAgentInfo: () => ({ agentSessionId: "a1", transcriptPath: "/t.jsonl" }),
  summarize: async () => ({ text: "Did it.", origin: "agent", fallbackReason: null, prUrl: null }),
  countCommits: async () => 1,
  isConnected: () => true,
  send: () => {},
  log: () => {},
  ...patch,
});

const summary = { sessionId: "s1", startedAt: 0, endedAt: 1, repoFullName: null } as SessionSummary;
const session = { id: "s1", cwd: "/w", driverName: "claude" } as SessionState;

describe("SummaryTextQueue", () => {
  it("wants text only for sessions whose org turned it on, and forgets them once taken", () => {
    const queue = new SummaryTextQueue(deps());
    queue.noteOrgs(new Map([["s1", org(true)], ["s2", org(undefined)]]));
    queue.noteLive("s1");
    expect(queue.take("s1")).toEqual({ wantsText: true, agentInfo: { agentSessionId: "a1", transcriptPath: "/t.jsonl" } });
    expect(queue.take("s1")).toEqual({ wantsText: false, agentInfo: undefined });
    expect(queue.take("s2").wantsText).toBe(false);
  });

  it("keeps no agent identity when the instance throws or has no transcript", () => {
    const throwing = new SummaryTextQueue(deps({ getAgentInfo: () => { throw new Error("gone"); } }));
    throwing.noteLive("s1");
    expect(throwing.take("s1").agentInfo).toBeUndefined();
    const noTranscript = new SummaryTextQueue(deps({ getAgentInfo: () => ({ agentSessionId: "a1", transcriptPath: null }) as never }));
    noTranscript.noteLive("s1");
    expect(noTranscript.take("s1").agentInfo).toBeUndefined();
  });

  it("sends with text, and drops the summary when the relay went away meanwhile", async () => {
    const send = vi.fn();
    const queue = new SummaryTextQueue(deps({ send }));
    queue.enqueue(session, summary, undefined);
    await queue.whenIdle();
    expect(send).toHaveBeenCalledWith({ type: "cli_session_summary", summary: expect.objectContaining({ text: "Did it." }) });
    const offline = vi.fn();
    const gone = new SummaryTextQueue(deps({ send: offline, isConnected: () => false }));
    gone.enqueue(session, summary, undefined);
    await gone.whenIdle();
    expect(offline).not.toHaveBeenCalled();
  });

  it("sends without text when summarising fails", async () => {
    const send = vi.fn();
    const queue = new SummaryTextQueue(deps({ send, summarize: () => Promise.reject(new Error("boom")) }));
    queue.enqueue(session, summary, undefined);
    await queue.whenIdle();
    expect(send).toHaveBeenCalledWith({ type: "cli_session_summary", summary });
  });
});
