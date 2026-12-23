import { describe, expect, it } from "vitest";
import { RelayToCliMsgSchema } from "../relay/relay-message-schemas.js";
import type { CliToRelayMsg, RelayToCliMsg } from "../relay/relay-protocol.js";
import { HandoffNoteSchema, type HandoffNote } from "./handoff.js";
import {
  FLAIO_MCP_CORE_TOOLS,
  FLAIO_MCP_BOARD_TOOLS,
  FLAIO_MCP_MEMORY_TOOLS,
  FLAIO_MCP_ORCHESTRATOR_TOOLS,
  FLAIO_MCP_PENDING_TOOLS,
  FLAIO_MCP_TOOLS,
  FLAIO_MCP_TOOLSETS,
  HandoffSessionInput,
  ListSessionsOutput,
  NotifyUserInput,
  ProposeMemoryInput,
  TeamMemoryItemOutputSchema,
  ReadSessionInput,
  ScheduleInput,
  SearchTeamMemoryInput,
  SendToSessionInput,
  StartSessionInput,
  isFlaioMcpToolset,
  isTicketBoundToolset,
  offeredTools,
  toolsetAllows,
  type FlaioMcpToolName,
} from "./mcp-tools.js";
import {
  PLATFORM_EVENT_KINDS,
  PLATFORM_EVENT_LIMITS,
  SESSION_OUTCOMES,
  SESSION_STARTERS,
  TEAM_MEMORY_LIMITS,
  sessionSummariesPath,
  teamMemoryPath,
  teamMemoryScope,
  type PlatformEvent,
  type SessionSummary,
  type SessionSummaryRecord,
  type TeamMemoryEntry,
  type TeamMemoryItem,
} from "./supervisor.js";

const sorted = (names: readonly string[]) => [...names].sort();

describe("orchestrator, team memory and handoff tool contracts", () => {
  it("registers the orchestrator and team memory tools next to the core tools", () => {
    expect(sorted(FLAIO_MCP_ORCHESTRATOR_TOOLS)).toEqual([
      "cancel_schedule",
      "handoff_session",
      "list_schedules",
      "list_sessions",
      "notify_user",
      "read_session",
      "schedule",
      "send_to_session",
      "start_session",
      "stop_session",
    ]);
    expect(sorted(FLAIO_MCP_MEMORY_TOOLS)).toEqual(["cite_team_memory", "propose_memory", "search_team_memory"]);
    expect(sorted(Object.keys(FLAIO_MCP_TOOLS))).toEqual(
      sorted([...FLAIO_MCP_CORE_TOOLS, ...FLAIO_MCP_ORCHESTRATOR_TOOLS, ...FLAIO_MCP_MEMORY_TOOLS, "ask_product", ...FLAIO_MCP_BOARD_TOOLS]),
    );
  });

  it("puts team memory and create_ticket in the ticket, orchestrator and session toolsets only", () => {
    for (const tool of [...FLAIO_MCP_MEMORY_TOOLS, ...FLAIO_MCP_BOARD_TOOLS]) {
      expect(toolsetAllows("ticket", tool)).toBe(true);
      expect(toolsetAllows(undefined, tool)).toBe(true);
      expect(toolsetAllows("orchestrator", tool)).toBe(true);
      expect(toolsetAllows("session", tool)).toBe(true);
      expect(toolsetAllows("pr_review", tool)).toBe(false);
      expect(toolsetAllows("pr_fix", tool)).toBe(false);
    }
    expect(sorted(FLAIO_MCP_TOOLSETS.session)).toEqual(sorted([...FLAIO_MCP_MEMORY_TOOLS, ...FLAIO_MCP_BOARD_TOOLS]));
    expect(sorted(FLAIO_MCP_TOOLSETS.orchestrator)).toEqual(
      sorted([...FLAIO_MCP_ORCHESTRATOR_TOOLS, ...FLAIO_MCP_MEMORY_TOOLS, "ask_product", ...FLAIO_MCP_BOARD_TOOLS]),
    );
  });

  it("keeps the orchestrator tools out of every other toolset, and ticket tools out of the new ones", () => {
    for (const tool of FLAIO_MCP_ORCHESTRATOR_TOOLS) {
      for (const toolset of ["ticket", "pr_review", "pr_fix", "session"] as const) {
        expect(toolsetAllows(toolset, tool)).toBe(false);
      }
    }
    for (const tool of FLAIO_MCP_CORE_TOOLS) {
      expect(toolsetAllows("orchestrator", tool)).toBe(false);
      expect(toolsetAllows("session", tool)).toBe(false);
    }
  });

  it("knows the toolsets and which of them have a ticket", () => {
    for (const t of ["ticket", "pr_review", "pr_fix", "orchestrator", "session"]) expect(isFlaioMcpToolset(t)).toBe(true);
    for (const t of ["bogus", "", "toString", "constructor", null, undefined, 1]) expect(isFlaioMcpToolset(t)).toBe(false);
    expect(isTicketBoundToolset("ticket")).toBe(true);
    expect(isTicketBoundToolset("pr_fix")).toBe(true);
    expect(isTicketBoundToolset(undefined)).toBe(true);
    expect(isTicketBoundToolset("orchestrator")).toBe(false);
    expect(isTicketBoundToolset("session")).toBe(false);
  });

  it("offers no tool that is still pending", () => {
    // Every new tool starts out pending; a stream removes its group when its handlers land.
    for (const tool of FLAIO_MCP_PENDING_TOOLS) {
      expect(Object.keys(FLAIO_MCP_TOOLS)).toContain(tool);
      expect(FLAIO_MCP_CORE_TOOLS as readonly FlaioMcpToolName[]).not.toContain(tool);
    }
    for (const toolset of Object.keys(FLAIO_MCP_TOOLSETS)) {
      if (!isFlaioMcpToolset(toolset)) throw new Error("unreachable");
      for (const tool of offeredTools(toolset)) {
        expect(FLAIO_MCP_PENDING_TOOLS).not.toContain(tool);
        expect(toolsetAllows(toolset, tool)).toBe(true);
      }
    }
    expect(sorted(offeredTools("pr_review"))).toEqual(["get_ticket_context", "report_progress", "submit_review"]);
  });

  it("applies the documented defaults and bounds of the tool inputs", () => {
    expect(ReadSessionInput.parse({ sessionId: "s1" })).toEqual({ sessionId: "s1", maxLines: 100 });
    expect(ReadSessionInput.safeParse({ sessionId: "s1", maxLines: 0 }).success).toBe(false);
    expect(ReadSessionInput.safeParse({ sessionId: "s1", maxLines: 501 }).success).toBe(false);
    expect(ReadSessionInput.safeParse({ sessionId: "" }).success).toBe(false);

    expect(StartSessionInput.parse({ driver: "claude", cwd: "/repo" })).toEqual({ driver: "claude", cwd: "/repo" });
    // The handler asks for driver and cwd when no ticketId is given.
    expect(StartSessionInput.safeParse({ ticketId: "t1", mode: "plan" }).success).toBe(true);
    expect(StartSessionInput.safeParse({ ticketId: "t1", mode: "later" }).success).toBe(false);
    expect(StartSessionInput.safeParse({ driver: "claude", cwd: "/repo", prompt: "" }).success).toBe(false);

    expect(SendToSessionInput.parse({ sessionId: "s1", text: "yes" }).submit).toBe(true);
    expect(SendToSessionInput.safeParse({ sessionId: "s1", text: "" }).success).toBe(false);

    expect(ScheduleInput.parse({ when: "0 9 * * 1-5", instruction: "Check CI" })).toEqual({
      when: "0 9 * * 1-5",
      instruction: "Check CI",
    });
    expect(ScheduleInput.safeParse({ when: "2026-12-10T09:00:00Z", instruction: "Once", label: "one-off" }).success).toBe(true);
    expect(ScheduleInput.safeParse({ when: "", instruction: "x" }).success).toBe(false);
    expect(ScheduleInput.safeParse({ when: "* * * * *" }).success).toBe(false);

    expect(NotifyUserInput.parse({ message: "CI is red" }).urgency).toBe("normal");
    expect(NotifyUserInput.safeParse({ message: "x", urgency: "critical" }).success).toBe(false);

    expect(HandoffSessionInput.parse({ sessionId: "s1", driver: "codex" })).toEqual({ sessionId: "s1", driver: "codex" });
    expect(HandoffSessionInput.safeParse({ sessionId: "s1" }).success).toBe(false);

    expect(SearchTeamMemoryInput.parse({ query: "deploy" }).limit).toBe(TEAM_MEMORY_LIMITS.searchDefault);
    expect(SearchTeamMemoryInput.safeParse({ query: "deploy", limit: TEAM_MEMORY_LIMITS.searchMax + 1 }).success).toBe(false);
    expect(SearchTeamMemoryInput.safeParse({ query: "" }).success).toBe(false);

    expect(ProposeMemoryInput.parse({ title: "T", body: "B" }).scope).toBe("repo");
    expect(ProposeMemoryInput.safeParse({ title: "T", body: "B", scope: "world" }).success).toBe(false);
    expect(ProposeMemoryInput.parse({ title: "T", body: "B", scope: "product" }).scope).toBe("product");
    expect(TeamMemoryItemOutputSchema.shape.scope.safeParse("product").success).toBe(false);
    expect(ProposeMemoryInput.safeParse({ title: "T", body: "x".repeat(TEAM_MEMORY_LIMITS.body + 1) }).success).toBe(false);
  });

  it("describes a session the way list_sessions returns it", () => {
    const session = {
      sessionId: "s1",
      driver: "claude",
      displayName: "Claude Code",
      cwd: "/repo",
      status: "waiting_permission",
      detailedStatus: "tool_approval",
      currentTool: "Bash",
      model: "claude-fable-5-2",
      costUsd: 1.25,
      contextUsedPercent: 42,
      linesAdded: 10,
      linesRemoved: 2,
      ticketId: null,
      lastActivityAt: 1_700_000_000_000,
      isOrchestrator: false,
    };
    expect(ListSessionsOutput.parse({ sessions: [session] }).sessions[0]).toEqual(session);
    expect(ListSessionsOutput.safeParse({ sessions: [{ ...session, status: "sleeping" }] }).success).toBe(false);
    const { isOrchestrator: _omitted, ...missing } = session;
    expect(ListSessionsOutput.safeParse({ sessions: [missing] }).success).toBe(false);
  });

  it("parses a handoff note and fills the empty lists", () => {
    const note: HandoffNote = HandoffNoteSchema.parse({
      summary: "Half-way through the retry change.",
      remaining: ["Add the backoff test"],
      source: { driver: "claude", model: null, sessionId: "s1" },
    });
    expect(note).toEqual({
      summary: "Half-way through the retry change.",
      done: [],
      remaining: ["Add the backoff test"],
      filesTouched: [],
      decisions: [],
      openQuestions: [],
      source: { driver: "claude", model: null, sessionId: "s1" },
    });
    expect(HandoffNoteSchema.safeParse({ summary: "x" }).success).toBe(false);
    expect(HandoffNoteSchema.safeParse({ summary: "", source: note.source }).success).toBe(false);
  });
});

describe("supervisor relay contracts", () => {
  const base = {
    id: "gh:acme/widgets:check_run:123",
    repoFullName: "acme/widgets",
    occurredAt: 1_700_000_000_000,
    title: "CI failed on feature/x",
    url: "https://github.com/acme/widgets/actions/runs/1",
  };

  const events: PlatformEvent[] = [
    {
      ...base,
      kind: "ci_failed",
      payload: { prNumber: 7, branch: "feature/x", headSha: "a".repeat(40), checkName: "test", conclusion: "failure", summary: null },
    },
    {
      ...base,
      kind: "pr_opened",
      payload: { prNumber: 7, prTitle: "Add x", author: "octo", headRef: "feature/x", baseRef: "main", draft: false },
    },
    { ...base, kind: "pr_review_submitted", payload: { prNumber: 7, reviewer: "octo", state: "changes_requested", body: "Nit." } },
    { ...base, kind: "pr_merged", payload: { prNumber: 7, mergedBy: null, mergeSha: null, baseRef: "main" } },
    { ...base, kind: "issue_assigned", payload: { issueNumber: 3, issueTitle: "Bug", assignee: "octo", ticketId: null } },
    {
      ...base,
      repoFullName: null,
      kind: "job_finished",
      payload: { jobId: "j1", jobKind: "implement", ticketId: "t1", status: "done", result: "success", summary: "Done." },
    },
  ];

  it("accepts relay_platform_event for every event kind", () => {
    expect(events.map((e) => e.kind)).toEqual([...PLATFORM_EVENT_KINDS]);
    for (const event of events) {
      const msg: RelayToCliMsg = { type: "relay_platform_event", event };
      const parsed = RelayToCliMsgSchema.safeParse(msg);
      expect(parsed.success, event.kind).toBe(true);
      expect(parsed.success && parsed.data.type === "relay_platform_event" && parsed.data.event).toEqual(event);
    }
  });

  it("rejects malformed platform events", () => {
    const [ci] = events;
    const bad = [
      { ...ci, kind: "deploy_failed" },
      { ...ci, id: "" },
      { ...ci, url: "javascript:alert(1)" },
      { ...ci, url: "http://example.com/x" },
      { ...ci, title: "x".repeat(PLATFORM_EVENT_LIMITS.title + 1) },
      { ...ci, payload: { ...ci.payload, conclusion: "success" } },
      { ...ci, payload: { ...ci.payload, summary: "x".repeat(PLATFORM_EVENT_LIMITS.text + 1) } },
      // A payload of another kind does not pass for this kind.
      { ...ci, payload: events[1].payload },
      { ...ci, payload: undefined },
    ];
    for (const event of bad) {
      expect(RelayToCliMsgSchema.safeParse({ type: "relay_platform_event", event }).success).toBe(false);
    }
    expect(RelayToCliMsgSchema.safeParse({ type: "relay_platform_event" }).success).toBe(false);
  });

  const item: TeamMemoryItem = { id: "m1", title: "Deploys go through CI", body: "Never deploy from a laptop.", scope: "repo", updatedAt: 1 };

  it("accepts relay_team_memory and the memory results", () => {
    const messages: RelayToCliMsg[] = [
      { type: "relay_team_memory", sessionId: "s1", orgId: "o1", repoFullName: "acme/widgets", entries: [item] },
      { type: "relay_team_memory", sessionId: "s1", orgId: "o1", repoFullName: "acme/widgets", entries: [] },
      { type: "relay_memory_search_result", requestId: "r1", entries: [item], error: null },
      { type: "relay_memory_search_result", requestId: "r1", entries: [], error: "No organisation for this session" },
      { type: "relay_memory_propose_result", requestId: "r2", proposalId: "m2", error: null },
      { type: "relay_memory_propose_result", requestId: "r2", proposalId: null, error: "Not allowed" },
    ];
    for (const msg of messages) {
      const parsed = RelayToCliMsgSchema.safeParse(msg);
      expect(parsed.success, msg.type).toBe(true);
      expect(parsed.success && parsed.data).toEqual(msg);
    }
  });

  it("rejects malformed team memory messages", () => {
    const tooMany = Array.from({ length: TEAM_MEMORY_LIMITS.syncMax + 1 }, (_, i) => ({ ...item, id: `m${i}` }));
    const bad = [
      { type: "relay_team_memory", sessionId: "s1", orgId: "o1", repoFullName: "acme/widgets", entries: tooMany },
      { type: "relay_team_memory", sessionId: "s1", orgId: "o1", repoFullName: "acme/widgets", entries: [{ ...item, scope: "world" }] },
      { type: "relay_team_memory", sessionId: "s1", orgId: "o1", entries: [item] },
      {
        type: "relay_team_memory",
        sessionId: "s1",
        orgId: "o1",
        repoFullName: "acme/widgets",
        entries: [{ ...item, body: "x".repeat(TEAM_MEMORY_LIMITS.body + 1) }],
      },
      { type: "relay_memory_search_result", requestId: "r1", entries: [item] },
      { type: "relay_memory_search_result", entries: [], error: null },
      { type: "relay_memory_propose_result", requestId: "r2", error: null },
    ];
    for (const msg of bad) expect(RelayToCliMsgSchema.safeParse(msg).success).toBe(false);
  });

  it("types the CLI -> relay messages", () => {
    const summary: SessionSummary = {
      sessionId: "s1",
      driver: "claude",
      model: null,
      repoFullName: "acme/widgets",
      cwdBasename: "widgets",
      startedAt: 1_000,
      endedAt: 61_000,
      durationMs: 60_000,
      exitCode: 0,
      outcome: "completed",
      startedBy: "user",
    };
    const messages: CliToRelayMsg[] = [
      { type: "cli_session_summary", summary },
      { type: "cli_session_summary", summary: { ...summary, costUsd: 0.4, linesAdded: 3, linesRemoved: 1, ticketId: "t1", exitCode: null, outcome: "handed_off", startedBy: "orchestrator" } },
      { type: "cli_memory_search", requestId: "r1", sessionId: "s1", repoFullName: "acme/widgets", query: "deploy" },
      { type: "cli_memory_propose", requestId: "r2", sessionId: null, repoFullName: null, title: "T", body: "B", scope: "org" },
    ];
    expect(messages.map((m) => m.type)).toEqual(["cli_session_summary", "cli_session_summary", "cli_memory_search", "cli_memory_propose"]);
    expect(SESSION_OUTCOMES).toEqual(["completed", "failed", "stopped", "handed_off"]);
    expect(SESSION_STARTERS).toEqual(["user", "orchestrator", "job", "schedule", "event"]);

    const record: SessionSummaryRecord = { ...summary, id: summary.sessionId, ownerUid: "u1", orgId: null, teamId: null, createdAt: 62_000 };
    expect(record.id).toBe("s1");
    expect(sessionSummariesPath("u1")).toBe("users/u1/sessionSummaries");
  });

  it("derives the scope of a team memory entry", () => {
    const entry: TeamMemoryEntry = {
      id: "m1",
      orgId: "o1",
      title: "T",
      body: "B",
      status: "pending",
      authorUid: "u1",
      createdAt: 1,
      updatedAt: 1,
    };
    expect(teamMemoryScope(entry)).toBe("org");
    expect(teamMemoryScope({ ...entry, teamId: "team1" })).toBe("team");
    expect(teamMemoryScope({ ...entry, teamId: "team1", repoFullName: "acme/widgets" })).toBe("repo");
    expect(teamMemoryScope({ teamId: null, repoFullName: null })).toBe("org");
    expect(teamMemoryPath("o1")).toBe("orgs/o1/teamMemory");
  });
});
