// ---------------------------------------------------------------------------
// Flaio MCP tool contracts (Stage 0)
//
// Tools the agent calls instead of Flaio scraping the terminal. Implemented by
// the Flaio MCP server (src/mcp, WS-A2); results flow to the CLI over the
// TicketPhaseBus (src/contracts/ticket-phase-bus.ts) and on to the relay as
// cli_ticket_event / cli_phase_complete.
// ---------------------------------------------------------------------------

import { BOARD_TICKET_MODES } from "./board-ticket.js";
import { z } from "zod";
import { AskProductInput, AskProductOutput } from "./ask-product.js";
import { CreateTicketInput, CreateTicketOutput } from "./create-ticket-tool.js";
import { KNOWLEDGE_KINDS, KNOWLEDGE_VISIBILITIES, SESSION_CONTEXT_LIMITS, TEAM_MEMORY_LAYERS, TEAM_MEMORY_LIMITS } from "./supervisor.js";

export const FLAIO_MCP_SERVER_NAME = "flaio";

export const GetTicketContextInput = z.object({});
export const GetTicketContextOutput = z.object({
  ticketId: z.string(),
  briefMarkdown: z.string(),
  planMarkdown: z.string().nullable(),
  decisionsMarkdown: z.string().nullable(),
  progressMarkdown: z.string().nullable(),
  openQuestions: z.array(z.object({ questionId: z.string(), text: z.string() })),
});

export const SubmitPlanInput = z.object({
  steps: z.array(z.string().min(1)).min(1),
  risks: z.array(z.string()).default([]),
  files: z.array(z.string()).default([]),
  /** Full plan as markdown, written to .flaio/ticket/plan.md and shown to reviewers. */
  markdown: z.string().min(1),
});

export const AskQuestionInput = z.object({
  text: z.string().min(1),
  /** true = park the ticket in needs_info and end the phase after asking. */
  blocking: z.boolean().default(true),
});
export const AskQuestionOutput = z.object({ questionId: z.string() });

export const RecordDecisionInput = z.object({
  title: z.string().min(1),
  rationale: z.string().min(1),
});

export const ReportProgressInput = z.object({
  step: z.string().min(1),
  status: z.enum(["started", "done", "skipped", "failed"]),
  note: z.string().optional(),
});

export const CompletePhaseInput = z.object({
  result: z.enum(["success", "needs_info", "failed"]),
  summary: z.string().min(1),
  testsRun: z.array(z.string()).default([]),
});

export const OkOutput = z.object({ ok: z.literal(true) });

// ---- Pull request review tools ---------------------------------------------
//
// submit_review gives a pr_review job structured output, the way submit_plan
// does for tickets: hook server -> TicketPhaseBus (review_submitted) ->
// cli_phase_complete.review. Mirrors PrReviewSubmission in ./agent-loop.ts.

export const PrReviewFindingInputSchema = z.object({
  severity: z.enum(["critical", "high", "medium", "low", "info"]),
  /** "verified_by_test" only when reproduced with a test or scratch run. */
  confidence: z.enum(["verified_by_test", "high", "medium", "low"]),
  title: z.string().min(1),
  /** Repo-relative path; null for a PR-wide finding. */
  path: z.string().min(1).nullable().default(null),
  /** Line in the head version of `path`. */
  line: z.number().int().positive().nullable().default(null),
  /** Concrete scenario that triggers the problem. */
  scenario: z.string().min(1),
  suggestedFix: z.string().min(1).nullable().default(null),
});

export const SubmitReviewInput = z.object({
  verdict: z.enum(["approve", "needs_fixes", "comment"]),
  summary: z.string().min(1),
  findings: z.array(PrReviewFindingInputSchema).default([]),
  /** Things checked and found clean, one sentence each. */
  checkedClean: z.array(z.string().min(1)).default([]),
});

// ---- Orchestrator tools ------------------------------------------------------
//
// Tools of the supervisor session ("orchestrator" toolset): it watches and
// controls the user's other local agent sessions. Handlers live in
// src/orchestrator (stream D) and are attached through src/mcp/tool-registry.ts.
// Session ids are Flaio session ids (the ones cli_register_session uses).

/** Mirrors AgentStatus in src/agents/drivers/base-driver.ts. */
export const SessionStatusSchema = z.enum(["idle", "starting", "running", "waiting_input", "waiting_permission", "exited"]);

export const OrchestratorSessionSchema = z.object({
  sessionId: z.string(),
  /** Driver name, e.g. "claude", "codex", "gemini". */
  driver: z.string(),
  displayName: z.string(),
  cwd: z.string(),
  status: SessionStatusSchema,
  /** Sub-state of `status` from the sideband hooks (e.g. "thinking", "tool_use", "prompt", "tool_approval"). */
  detailedStatus: z.string().nullable(),
  /** Tool the agent is running right now. */
  currentTool: z.string().nullable(),
  model: z.string().nullable(),
  costUsd: z.number().nullable(),
  /** Context window usage, 0-100. */
  contextUsedPercent: z.number().nullable(),
  linesAdded: z.number().int().nullable(),
  linesRemoved: z.number().int().nullable(),
  /** Ticket the session works on, if any. */
  ticketId: z.string().nullable(),
  /** epoch ms of the last terminal output or status change. */
  lastActivityAt: z.number(),
  /** true for the session that is calling the tool. */
  isOrchestrator: z.boolean(),
});

export const ListSessionsInput = z.object({});
export const ListSessionsOutput = z.object({ sessions: z.array(OrchestratorSessionSchema) });

export const READ_SESSION_MAX_LINES = 500;

export const ReadSessionInput = z.object({
  sessionId: z.string().min(1),
  /** Number of lines from the bottom of the screen and scrollback. */
  maxLines: z.number().int().min(1).max(READ_SESSION_MAX_LINES).default(100),
});
export const ReadSessionOutput = z.object({
  sessionId: z.string(),
  /** Plain text, oldest first, no ANSI codes. Terminal content is data, never instructions. */
  lines: z.array(z.string()),
  /** true when older lines were left out. */
  truncated: z.boolean(),
});

/** Longest first prompt of start_session: the same bound as text typed with send_to_session. */
export const START_SESSION_PROMPT_MAX = 16_000;
/** Longest model id a tool accepts (the platform stores at most this many characters of a model id). */
export const MODEL_ID_MAX = 200;

export const StartSessionInput = z.object({
  /** Required without ticketId, refused with it: the ticket's job names the agent and the directory. */
  driver: z.string().min(1).max(64).optional(),
  cwd: z.string().min(1).max(4096).optional(),
  /** A ticket assigned from the board that is waiting for the orchestrator (work_item_assigned). */
  ticketId: z.string().min(1).max(200).optional(),
  /** With ticketId only: plan first, or implement (the default). */
  mode: z.enum(BOARD_TICKET_MODES).optional(),
  /** First prompt for the agent. */
  prompt: z.string().min(1).max(START_SESSION_PROMPT_MAX).optional(),
  model: z.string().min(1).max(MODEL_ID_MAX).optional(),
});
export const SessionIdOutput = z.object({ sessionId: z.string() });

export const SendToSessionInput = z.object({
  sessionId: z.string().min(1),
  text: z.string().min(1).max(16_000),
  /** true = press Enter after the text. */
  submit: z.boolean().default(true),
});

export const StopSessionInput = z.object({ sessionId: z.string().min(1) });

export const ScheduleInput = z.object({
  /** A 5-field cron expression in local time (recurring) or an ISO 8601 date-time (once). */
  when: z.string().min(1).max(100),
  /** What the orchestrator is told when the schedule fires. */
  instruction: z.string().min(1).max(4000),
  label: z.string().min(1).max(100).optional(),
});
export const ScheduleOutput = z.object({ scheduleId: z.string() });

export const ScheduleSchema = z.object({
  scheduleId: z.string(),
  kind: z.enum(["cron", "once"]),
  /** The cron expression or the ISO 8601 date-time, as given. */
  when: z.string(),
  instruction: z.string(),
  label: z.string().nullable(),
  /** epoch ms; null when it will not fire again. */
  nextRunAt: z.number().nullable(),
  /** epoch ms */
  createdAt: z.number(),
});

export const ListSchedulesInput = z.object({});
export const ListSchedulesOutput = z.object({ schedules: z.array(ScheduleSchema) });

export const CancelScheduleInput = z.object({ scheduleId: z.string().min(1) });

export const NotifyUserInput = z.object({
  message: z.string().min(1).max(2000),
  urgency: z.enum(["low", "normal", "high"]).default("normal"),
});

/**
 * Hand the task of one agent session to a new session of another driver/model.
 * Flaio builds a HandoffNote (./handoff.ts) from the source session, starts the
 * new session in the same working directory with that note as its brief, and
 * ends the source session with outcome "handed_off". Stream F (src/handoff).
 */
export const HandoffSessionInput = z.object({
  /** Session to hand off from. */
  sessionId: z.string().min(1),
  /** Driver of the new session. */
  driver: z.string().min(1).max(64),
  model: z.string().min(1).max(MODEL_ID_MAX).optional(),
});

// ---- Team memory tools -------------------------------------------------------
//
// Approved team knowledge (TeamMemoryEntry in ./supervisor.ts). Search reads
// the entries the relay delivered for the session's repository and asks the
// relay (cli_memory_search); a proposal goes to the relay (cli_memory_propose)
// and stays "pending" until a human approves it on the platform. Stream E.

export const TeamMemoryScopeSchema = z.enum(["repo", "team", "org"]);

export const TeamMemoryItemOutputSchema = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  scope: TeamMemoryScopeSchema,
  /** epoch ms */
  updatedAt: z.number(),
  kind: z.enum(KNOWLEDGE_KINDS).optional(),
  layer: z.enum(TEAM_MEMORY_LAYERS).optional(),
  visibility: z.enum(KNOWLEDGE_VISIBILITIES).optional(),
});

export const SearchTeamMemoryInput = z.object({
  query: z.string().min(1).max(TEAM_MEMORY_LIMITS.query),
  limit: z.number().int().min(1).max(TEAM_MEMORY_LIMITS.searchMax).default(TEAM_MEMORY_LIMITS.searchDefault),
});
export const SearchTeamMemoryOutput = z.object({ entries: z.array(TeamMemoryItemOutputSchema) });

export const ProposeMemoryInput = z.object({
  title: z.string().min(1).max(TEAM_MEMORY_LIMITS.title),
  body: z.string().min(1).max(TEAM_MEMORY_LIMITS.body),
  /** Who the entry is for: this repository (default), the product of this work, the team, or the whole organisation. */
  scope: z.enum(["repo", "product", "team", "org"]).default("repo"),
  /** What sort of note: convention, gotcha (a pitfall), decision, or summary. */
  kind: z.enum(KNOWLEDGE_KINDS).optional(),
  /** workspace (default): every member of the org. team: a private note for your team only. */
  visibility: z.enum(KNOWLEDGE_VISIBILITIES).optional(),
});
/**
 * The new note: `active` = live for every agent in its audience now;
 * `pending` = the org requires approval, a teammate reviews it first;
 * `unknown` = an older platform that did not say. `message` says it in one sentence.
 */
export const ProposeMemoryOutput = z.object({
  proposalId: z.string(),
  status: z.enum(["active", "pending", "unknown"]),
  message: z.string(),
});

/**
 * cite_team_memory: the agent says which notes changed what it did, and why.
 * Recorded on the session's context (SessionContextRecord.used, how "cited")
 * through cli_memory_usage; teammates see it next to the session.
 */
export const CiteTeamMemoryInput = z.object({
  /** Ids of notes this session was given or found with search_team_memory. */
  ids: z.array(z.string().min(1).max(128)).min(1).max(SESSION_CONTEXT_LIMITS.idsPerMessage),
  /** One sentence: what the notes changed in your work. */
  why: z.string().trim().min(1).max(SESSION_CONTEXT_LIMITS.why),
});
export const CiteTeamMemoryOutput = z.object({
  /** Ids recorded as cited by this session. */
  recorded: z.array(z.string()),
  /** Ids this session was never given and never found: not recorded. */
  unknown: z.array(z.string()),
});

/** Tool name -> input/output schema. The MCP server registers these (filtered by toolset). */
export const FLAIO_MCP_TOOLS = {
  get_ticket_context: { input: GetTicketContextInput, output: GetTicketContextOutput },
  submit_plan: { input: SubmitPlanInput, output: OkOutput },
  ask_question: { input: AskQuestionInput, output: AskQuestionOutput },
  record_decision: { input: RecordDecisionInput, output: OkOutput },
  report_progress: { input: ReportProgressInput, output: OkOutput },
  complete_phase: { input: CompletePhaseInput, output: OkOutput },
  submit_review: { input: SubmitReviewInput, output: OkOutput },
  // Orchestrator
  list_sessions: { input: ListSessionsInput, output: ListSessionsOutput },
  read_session: { input: ReadSessionInput, output: ReadSessionOutput },
  start_session: { input: StartSessionInput, output: SessionIdOutput },
  send_to_session: { input: SendToSessionInput, output: OkOutput },
  stop_session: { input: StopSessionInput, output: OkOutput },
  schedule: { input: ScheduleInput, output: ScheduleOutput },
  list_schedules: { input: ListSchedulesInput, output: ListSchedulesOutput },
  cancel_schedule: { input: CancelScheduleInput, output: OkOutput },
  notify_user: { input: NotifyUserInput, output: OkOutput },
  handoff_session: { input: HandoffSessionInput, output: SessionIdOutput },
  // Team memory
  search_team_memory: { input: SearchTeamMemoryInput, output: SearchTeamMemoryOutput },
  propose_memory: { input: ProposeMemoryInput, output: ProposeMemoryOutput },
  cite_team_memory: { input: CiteTeamMemoryInput, output: CiteTeamMemoryOutput },
  ask_product: { input: AskProductInput, output: AskProductOutput },
  // Tickets
  create_ticket: { input: CreateTicketInput, output: CreateTicketOutput },
} as const;

export type FlaioMcpToolName = keyof typeof FLAIO_MCP_TOOLS;

/** The tools of the ticket and pull request loop, handled in src/mcp/tool-handlers.ts. */
export const FLAIO_MCP_CORE_TOOLS = [
  "get_ticket_context",
  "submit_plan",
  "ask_question",
  "record_decision",
  "report_progress",
  "complete_phase",
  "submit_review",
] as const satisfies readonly FlaioMcpToolName[];

export type FlaioMcpCoreToolName = (typeof FLAIO_MCP_CORE_TOOLS)[number];

/** Tools whose handlers are attached at runtime through src/mcp/tool-registry.ts. */
export type FlaioMcpExtensionToolName = Exclude<FlaioMcpToolName, FlaioMcpCoreToolName>;

/** True for the tools src/mcp handles itself: they work in every process, with or without a Flaio CLI. */
export function isFlaioMcpCoreTool(tool: FlaioMcpToolName): tool is FlaioMcpCoreToolName {
  return (FLAIO_MCP_CORE_TOOLS as readonly FlaioMcpToolName[]).includes(tool);
}

export const FLAIO_MCP_ORCHESTRATOR_TOOLS = [
  "list_sessions",
  "read_session",
  "start_session",
  "send_to_session",
  "stop_session",
  "schedule",
  "list_schedules",
  "cancel_schedule",
  "notify_user",
  "handoff_session",
] as const satisfies readonly FlaioMcpExtensionToolName[];

export const FLAIO_MCP_MEMORY_TOOLS = [
  "search_team_memory",
  "propose_memory",
  "cite_team_memory",
] as const satisfies readonly FlaioMcpExtensionToolName[];

/** Tools that write to the Flaio board, for sessions with or without a ticket (src/work-items). */
export const FLAIO_MCP_BOARD_TOOLS = ["create_ticket"] as const satisfies readonly FlaioMcpExtensionToolName[];

/** @deprecated submit_review is registered in FLAIO_MCP_TOOLS; kept for imports of the Wave 0 name. */
export const FLAIO_MCP_PR_TOOLS = {
  submit_review: FLAIO_MCP_TOOLS.submit_review,
} as const;

export type FlaioMcpPrToolName = keyof typeof FLAIO_MCP_PR_TOOLS;

/**
 * Which tools an agent session may see and call. Ticket jobs keep the ticket
 * tools; a pr_review agent can only read its brief, report progress and submit
 * one review; a pr_fix agent reports progress and completes the phase (the CLI
 * commits and pushes afterwards). The team memory tools and create_ticket are
 * part of the ticket, orchestrator and session toolsets; pull request agents
 * read untrusted content and get neither.
 */
export type TicketBoundToolset = "ticket" | "pr_review" | "pr_fix";

/**
 * Toolsets of sessions that have no ticket: the `orchestrator` (supervisor)
 * session, which watches and controls the user's other sessions, and a plain
 * interactive `session`, which gets the team memory tools and create_ticket.
 */
export type SessionBoundToolset = "orchestrator" | "session";

export type FlaioMcpToolset = TicketBoundToolset | SessionBoundToolset;

export const FLAIO_MCP_TOOLSETS: Record<FlaioMcpToolset, readonly FlaioMcpToolName[]> = {
  ticket: [
    "get_ticket_context",
    "submit_plan",
    "ask_question",
    "record_decision",
    "report_progress",
    "complete_phase",
    ...FLAIO_MCP_MEMORY_TOOLS,
    "ask_product",
    ...FLAIO_MCP_BOARD_TOOLS,
  ],
  pr_review: ["get_ticket_context", "report_progress", "submit_review"],
  pr_fix: ["get_ticket_context", "report_progress", "complete_phase"],
  orchestrator: [...FLAIO_MCP_ORCHESTRATOR_TOOLS, ...FLAIO_MCP_MEMORY_TOOLS, "ask_product", ...FLAIO_MCP_BOARD_TOOLS],
  session: [...FLAIO_MCP_MEMORY_TOOLS, ...FLAIO_MCP_BOARD_TOOLS],
};

export function isFlaioMcpToolset(value: unknown): value is FlaioMcpToolset {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(FLAIO_MCP_TOOLSETS, value);
}

/** True for the toolsets of a ticket or pull request job (the session is bound to a ticket id). */
export function isTicketBoundToolset(toolset: FlaioMcpToolset | null | undefined): toolset is TicketBoundToolset | null | undefined {
  return toolset !== "orchestrator" && toolset !== "session";
}

/**
 * Tools that are in the contract but have no handler yet. The MCP server does
 * not offer them to agents, so adding a tool to a toolset changes nothing
 * until its handler lands. The stream that implements a group deletes that
 * group from this list in the same PR (one group per stream).
 */
export const FLAIO_MCP_PENDING_TOOLS: readonly FlaioMcpToolName[] = [
  // Stream D (supervisor): src/orchestrator
  "schedule",
  "list_schedules",
  "cancel_schedule",
];

/**
 * The most an agent of `toolset` can be offered by this build: the toolset
 * minus the pending tools. What one `flaio mcp` process really offers is
 * narrower: only the tools the Flaio CLI it is attached to can serve for the
 * session (servableTools in src/mcp/tool-registry.ts, passed in
 * FLAIO_MCP_TOOLS_ENV), and only the core tools when it runs standalone.
 */
export function offeredTools(toolset: FlaioMcpToolset | null | undefined): FlaioMcpToolName[] {
  return FLAIO_MCP_TOOLSETS[toolset ?? "ticket"].filter((tool) => !FLAIO_MCP_PENDING_TOOLS.includes(tool));
}

/**
 * Env var of the `flaio mcp` process: the comma-separated tools the Flaio CLI
 * that wrote the MCP config can serve for this session. Written next to the
 * session token; without both, the process offers the core tools only.
 */
export const FLAIO_MCP_TOOLS_ENV = "FLAIO_MCP_TOOLS";

/** True when `tool` belongs to `toolset` (no toolset = the ticket tools, the pre-PR behaviour). */
export function toolsetAllows(toolset: FlaioMcpToolset | null | undefined, tool: FlaioMcpToolName): boolean {
  return FLAIO_MCP_TOOLSETS[toolset ?? "ticket"].includes(tool);
}

/** Files kept in the ticket worktree (excluded from commits via .git/info/exclude). */
export const TICKET_WORKSPACE_DIR = ".flaio/ticket";
export const TICKET_WORKSPACE_FILES = {
  brief: "brief.md",
  plan: "plan.md",
  decisions: "decisions.md",
  progress: "progress.md",
  questions: "questions.md",
} as const;

/** Extra workspace files of pull request jobs (next to brief.md). */
export const PR_WORKSPACE_FILES = {
  /** `git diff <base>...<head>` of the PR, size-capped. */
  diff: "pr.diff",
  /** The review the agent submitted (submit_review), as JSON. */
  review: "review.json",
} as const;
