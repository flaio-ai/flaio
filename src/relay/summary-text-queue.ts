// ---------------------------------------------------------------------------
// Round 3 (K3), summary text: when relay_repo_detected said the org turned
// session summaries on, a session that is worth it (isSummaryWorthy: not
// handed off, at least five minutes or a commit) gets a five-line text
// written by its own agent from its local transcript (src/summaries), with a
// timeout and a git-facts fallback. The message then leaves once the text is
// ready instead of right away. Sessions flushed at shutdown get no text (no
// time to ask). The transcript itself never leaves the machine.
//
// This module is that state of the session summary reporter: which sessions get a
// summary text (their org turned it on), each live session's agent identity
// (the AgentSession is gone once the session ended), and the summaries
// waiting for their text. Edge state: the registries are replaced, never
// changed in place.
// ---------------------------------------------------------------------------

import type { SessionSummary } from "../contracts/supervisor.js";
import type { AgentSessionInfo } from "../agents/agent-session.js";
import type { SessionState } from "../store/app-store.js";
import { getSessionInstance } from "../store/app-store.js";
import {
  countCommitsSince,
  summarizeFromTranscript,
  type SummaryTextResult,
  type TranscriptSummaryInput,
} from "../summaries/index.js";
import type { CliSessionSummaryMsg } from "./relay-protocol.js";
import type { RelayState } from "./relay-store.js";
import { mapWith, mapWithout } from "./readonly-map.js";
import { addSummaryText } from "./session-summary-text.js";

export interface SummaryTextQueueDeps {
  getAgentInfo: (sessionId: string) => AgentSessionInfo | undefined;
  summarize: (input: TranscriptSummaryInput) => Promise<SummaryTextResult>;
  countCommits: (cwd: string, sinceMs: number) => Promise<number>;
  /** Nothing is queued: a summary whose relay went away while the agent wrote is dropped. */
  isConnected: () => boolean;
  send: (msg: CliSessionSummaryMsg) => void;
  log: (line: string) => void;
}

/** Reporter options for the summary text (tests replace them). */
export interface SummaryTextOverrides {
  /** Agent CLI session id and transcript of a live session (default: the AgentSession instance). */
  getAgentInfo?: (sessionId: string) => AgentSessionInfo | undefined;
  /** The agent's summary text (default: summarizeFromTranscript). */
  summarize?: (input: TranscriptSummaryInput) => Promise<SummaryTextResult>;
  /** Commits made in `cwd` since `sinceMs` (default: git log). */
  countCommits?: (cwd: string, sinceMs: number) => Promise<number>;
}

/** The reporter's queue: the overrides, or this process's sessions, agent and git. */
export function createSummaryTextQueue(
  overrides: SummaryTextOverrides,
  edges: Pick<SummaryTextQueueDeps, "isConnected" | "send" | "log">,
): SummaryTextQueue {
  return new SummaryTextQueue({
    getAgentInfo: overrides.getAgentInfo ?? ((id) => getSessionInstance(id)?.agentInfo),
    summarize: overrides.summarize ?? ((input) => summarizeFromTranscript(input)),
    countCommits: overrides.countCommits ?? countCommitsSince,
    ...edges,
  });
}

/** What the queue kept about an ended session. */
export interface SummaryTextTicket {
  wantsText: boolean;
  agentInfo: AgentSessionInfo | undefined;
}

export class SummaryTextQueue {
  /** Sessions whose org turned session summaries on. */
  private textEnabled: ReadonlySet<string> = new Set();
  private agentInfo: ReadonlyMap<string, AgentSessionInfo> = new Map();
  /** Summaries waiting for their text (tests await them through whenIdle). */
  private pending: ReadonlySet<Promise<void>> = new Set();

  constructor(private readonly deps: SummaryTextQueueDeps) {}

  /** relay_repo_detected settings: note the sessions whose org wants the text. */
  noteOrgs(detected: RelayState["sessionOrgSettings"]): void {
    const withText = [...detected].filter(([, org]) => org.sessionSummariesEnabled === true).map(([sessionId]) => sessionId);
    this.textEnabled = new Set([...this.textEnabled, ...withText]);
  }

  /** Keep a live session's agent identity: the AgentSession instance is gone once it ended. */
  noteLive(id: string): void {
    const info = this.liveAgentInfo(id);
    if (info?.transcriptPath) this.agentInfo = mapWith(this.agentInfo, id, { ...info });
  }

  /** The session ended: what was kept about it, now forgotten. */
  take(id: string): SummaryTextTicket {
    const ticket = { wantsText: this.textEnabled.has(id), agentInfo: this.agentInfo.get(id) };
    this.textEnabled = new Set([...this.textEnabled].filter((sessionId) => sessionId !== id));
    this.agentInfo = mapWithout(this.agentInfo, id);
    return ticket;
  }

  /**
   * Ask for the summary text when the session is worth it, then send.
   * Never rejects: any failure sends the summary without text.
   */
  enqueue(session: SessionState, summary: SessionSummary, agentInfo: AgentSessionInfo | undefined): void {
    const settled = this.sendWithText(session, summary, agentInfo).finally(() => {
      this.pending = new Set([...this.pending].filter((p) => p !== settled));
    });
    this.pending = new Set([...this.pending, settled]);
  }

  /** Resolves when every summary waiting for its text has been sent or dropped. */
  async whenIdle(): Promise<void> {
    if (this.pending.size === 0) return;
    await Promise.all([...this.pending]);
    return this.whenIdle();
  }

  /** The agent identity of a live session; undefined without an instance (tests, or a session being torn down). */
  private liveAgentInfo(id: string): AgentSessionInfo | undefined {
    try {
      return this.deps.getAgentInfo(id);
    } catch {
      return undefined;
    }
  }

  private async sendWithText(session: SessionState, summary: SessionSummary, agentInfo: AgentSessionInfo | undefined): Promise<void> {
    const { log } = this.deps;
    const withText = await addSummaryText(session, summary, agentInfo, this.deps).catch((err: unknown) => {
      log(`relay: summary text for ${session.id} failed: ${err instanceof Error ? err.message : String(err)}`);
      return summary;
    });
    if (!this.deps.isConnected()) {
      log(`relay: no session summary for ${session.id} (relay_disconnected after summarising)`);
      return;
    }
    try {
      this.deps.send({ type: "cli_session_summary", summary: withText });
    } catch (err) {
      log(`relay: session summary for ${session.id} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
