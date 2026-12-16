import { z } from "zod";
import { KNOWLEDGE_KINDS, KNOWLEDGE_VISIBILITIES, PLATFORM_EVENT_LIMITS, TEAM_MEMORY_LAYERS, TEAM_MEMORY_LIMITS } from "../contracts/supervisor.js";
import { LIVE_SESSION_LIMITS } from "../contracts/live-sessions.js";

// ---------------------------------------------------------------------------
// Zod schemas for runtime validation of Relay → CLI messages.
// Mirrors the TypeScript interfaces in relay-protocol.ts.
// ---------------------------------------------------------------------------

const RelayAuthOkSchema = z.object({
  type: z.literal("relay_auth_ok"),
});

const RelayAuthFailSchema = z.object({
  type: z.literal("relay_auth_fail"),
  reason: z.string(),
});

const RelayInputSchema = z.object({
  type: z.literal("relay_input"),
  sessionId: z.string(),
  data: z.string(),
  viewerId: z.string(),
});

const RelayResizeSchema = z.object({
  type: z.literal("relay_resize"),
  sessionId: z.string(),
  cols: z.number().int().min(1).max(500),
  rows: z.number().int().min(1).max(500),
});

const RelayViewerJoinedSchema = z.object({
  type: z.literal("relay_viewer_joined"),
  sessionId: z.string(),
  viewerId: z.string(),
  readonly: z.boolean().optional(),
});

const RelayViewerLeftSchema = z.object({
  type: z.literal("relay_viewer_left"),
  sessionId: z.string(),
  viewerId: z.string(),
});

const RelayCreateSessionSchema = z.object({
  type: z.literal("relay_create_session"),
  driverName: z.string().max(64),
  cwd: z.string().max(4096),
});

const RelayPingSchema = z.object({
  type: z.literal("relay_ping"),
});

const RelayViewerPublicKeySchema = z.object({
  type: z.literal("relay_viewer_public_key"),
  sessionId: z.string(),
  viewerId: z.string(),
  publicKey: z.string(),
  readonly: z.boolean().optional(),
});

const RelayEncryptedInputSchema = z.object({
  type: z.literal("relay_encrypted_input"),
  sessionId: z.string(),
  viewerId: z.string(),
  data: z.string(),
});

const RelayBrowseDirSchema = z.object({
  type: z.literal("relay_browse_dir"),
  requestId: z.string(),
  viewerId: z.string(),
  path: z.string().max(4096),
});

const RelayBrowseFilesSchema = z.object({
  type: z.literal("relay_browse_files"),
  requestId: z.string(),
  viewerId: z.string(),
  path: z.string().max(4096),
});

const RelayStartPlanningSchema = z.object({
  type: z.literal("relay_start_planning"),
  sessionId: z.string().optional(),
  ticketId: z.string(),
  ticketTitle: z.string(),
  ticketDescription: z.string(),
  systemInstructions: z.array(z.string()),
  cwd: z.string().max(4096),
  driverName: z.string().optional(),
  model: z.string().optional(),
  previousPlan: z.string().optional(),
  feedback: z.string().optional(),
  iteration: z.number().int().optional(),
  useWorktree: z.boolean().optional(),
});

const RelayStartInteractivePlanningSchema = z.object({
  type: z.literal("relay_start_interactive_planning"),
  sessionId: z.string().optional(),
  ticketId: z.string(),
  ticketTitle: z.string(),
  ticketDescription: z.string(),
  systemInstructions: z.array(z.string()),
  cwd: z.string().max(4096),
  driverName: z.string().optional(),
  model: z.string().optional(),
  useWorktree: z.boolean().optional(),
});

const RelayStartImplementationSchema = z.object({
  type: z.literal("relay_start_implementation"),
  sessionId: z.string().optional(),
  ticketId: z.string(),
  plan: z.string(),
  systemInstructions: z.array(z.string()),
  cwd: z.string().max(4096),
  driverName: z.string().optional(),
  model: z.string().optional(),
  useWorktree: z.boolean().optional(),
});

const RelayRequestChangesSchema = z.object({
  type: z.literal("relay_request_changes"),
  ticketId: z.string(),
  sessionId: z.string(),
  feedback: z.string(),
});

const RelayCloseSessionSchema = z.object({
  type: z.literal("relay_close_session"),
  sessionId: z.string(),
});

const RelayRequestGitInfoSchema = z.object({
  type: z.literal("relay_request_git_info"),
  requestId: z.string(),
  viewerId: z.string(),
  cwd: z.string().max(4096),
});

const RelayListDriversSchema = z.object({
  type: z.literal("relay_list_drivers"),
  viewerId: z.string(),
});

const RelaySessionRegisterRefusedSchema = z.object({
  type: z.literal("relay_session_register_refused"),
  sessionId: z.string(),
  reason: z.literal("session_id_in_use"),
});

const RelayRepoDetectedSchema = z.object({
  type: z.literal("relay_repo_detected"),
  sessionId: z.string(),
  orgId: z.string(),
  orgName: z.string(),
  repoId: z.string(),
  repoName: z.string(),
  repoFullName: z.string(),
  settings: z.object({
    agent: z.string().nullish(),
    model: z.string().nullish(),
    worktree: z.boolean().optional(),
    systemInstructions: z.array(z.object({
      label: z.string(),
      content: z.string(),
    })).optional(),
  }),
  enforced: z.object({
    agent: z.boolean().optional(),
    model: z.boolean().optional(),
    worktree: z.boolean().optional(),
  }),
  sessionSummariesEnabled: z.boolean().optional(),
});

const RelayUserSettingsSchema = z.object({
  type: z.literal("relay_user_settings"),
  worktreeDefaults: z.object({
    planning: z.boolean(),
    interactivePlanning: z.boolean(),
    implementation: z.boolean(),
  }),
});

// Virtual developer (Stage 0): job dispatch. Mirrors RelayRunJobMsg / RelayCancelJobMsg.

const JobKindSchema = z.enum([
  "plan",
  "implement",
  "revise_plan",
  "review_fixes",
  "ci_fix",
  "answer_resume",
  "pr_review",
  "pr_fix",
]);

// Pull requests (Wave 0). Mirrors PrJobSubject / PrFixInput in contracts/agent-loop.ts.
const PrJobSubjectSchema = z.object({
  type: z.literal("pr"),
  owner: z.string(),
  repo: z.string(),
  number: z.number().int(),
  headSha: z.string(),
  headRef: z.string(),
  baseRef: z.string(),
  isFork: z.boolean(),
});

const PrFixInputSchema = z.object({
  findingIds: z.array(z.string()),
  target: z.enum(["same_branch", "new_branch"]),
  newBranchName: z.string().optional(),
  maintainerCanModify: z.boolean().optional(),
  headRepository: z.string().max(200).optional(),
  pushPermission: z
    .object({
      repository: z.string().max(200),
      push: z.literal(true),
      checkedAt: z.number(),
    })
    .optional(),
});

const TicketAgentSessionSchema = z.object({
  id: z.string(),
  driver: z.string(),
  transcriptPath: z.string().optional(),
  runnerId: z.string().optional(),
  resumeCount: z.number().int(),
  lastResumedAt: z.number().optional(),
});

const JobSchema = z.object({
  id: z.string(),
  ticketId: z.string(),
  ownerUid: z.string(),
  orgId: z.string().nullable(),
  kind: JobKindSchema,
  prompt: z.string().nullable(),
  permissionMode: z.enum(["plan", "acceptEdits", "default"]),
  status: z.enum(["queued", "claimed", "running", "done", "failed", "cancelled"]),
  runnerId: z.string().nullable(),
  leaseExpiresAt: z.number().nullable(),
  attempts: z.number().int(),
  maxAttempts: z.number().int(),
  error: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  availableAt: z.number().nullable().optional(),
  runOptions: z
    .object({
      cwd: z.string().optional(),
      driverName: z.string().optional(),
      model: z.string().optional(),
      useWorktree: z.boolean().optional(),
      systemInstructions: z.array(z.string()).optional(),
      teamId: z.string().nullable().optional(),
      sessionId: z.string().optional(),
      iteration: z.number().optional(),
      runnerPreference: z.enum(["auto", "local", "cloud"]).optional(),
    })
    .nullable()
    .optional(),
  result: z.enum(["success", "needs_info", "failed"]).nullable().optional(),
  subject: PrJobSubjectSchema.nullable().optional(),
  reviewId: z.string().nullable().optional(),
  fix: PrFixInputSchema.nullable().optional(),
});

const RelayRunJobSchema = z.object({
  type: z.literal("relay_run_job"),
  job: JobSchema,
  ticket: z.object({
    id: z.string(),
    title: z.string(),
    cwd: z.string().max(4096),
    useWorktree: z.boolean(),
    driverName: z.string(),
    model: z.string().nullable(),
    agentSession: TicketAgentSessionSchema.nullable(),
  }),
  briefMarkdown: z.string().max(512 * 1024),
  systemInstructions: z.array(z.string()),
});

const RelayCancelJobSchema = z.object({
  type: z.literal("relay_cancel_job"),
  jobId: z.string(),
  ticketId: z.string(),
  reason: z.string(),
});

// Supervisor, team memory and dashboard. Mirrors RelayPlatformEventMsg,
// RelayTeamMemoryMsg, RelayMemorySearchResultMsg and RelayMemoryProposeResultMsg
// (types in contracts/supervisor.ts). Text from outside Flaio is length-capped
// here; it stays untrusted data for whoever reads it.

const eventText = z.string().max(PLATFORM_EVENT_LIMITS.text);
const eventName = z.string().max(PLATFORM_EVENT_LIMITS.name);

const platformEventBase = {
  id: z.string().min(1).max(200),
  repoFullName: z.string().max(200).nullable(),
  occurredAt: z.number(),
  title: z.string().max(PLATFORM_EVENT_LIMITS.title),
  url: z.string().max(PLATFORM_EVENT_LIMITS.url).regex(/^https:\/\//),
};

export const PlatformEventSchema = z.discriminatedUnion("kind", [
  z.object({
    ...platformEventBase,
    kind: z.literal("ci_failed"),
    payload: z.object({
      prNumber: z.number().int().nullable(),
      branch: eventName,
      headSha: z.string().max(64),
      checkName: eventName,
      conclusion: z.enum(["failure", "timed_out", "cancelled", "action_required"]),
      summary: eventText.nullable(),
    }),
  }),
  z.object({
    ...platformEventBase,
    kind: z.literal("pr_opened"),
    payload: z.object({
      prNumber: z.number().int(),
      prTitle: eventName,
      author: eventName,
      headRef: eventName,
      baseRef: eventName,
      draft: z.boolean(),
    }),
  }),
  z.object({
    ...platformEventBase,
    kind: z.literal("pr_review_submitted"),
    payload: z.object({
      prNumber: z.number().int(),
      reviewer: eventName,
      state: z.enum(["approved", "changes_requested", "commented"]),
      body: eventText.nullable(),
    }),
  }),
  z.object({
    ...platformEventBase,
    kind: z.literal("pr_merged"),
    payload: z.object({
      prNumber: z.number().int(),
      mergedBy: eventName.nullable(),
      mergeSha: z.string().max(64).nullable(),
      baseRef: eventName,
    }),
  }),
  z.object({
    ...platformEventBase,
    kind: z.literal("issue_assigned"),
    payload: z.object({
      issueNumber: z.number().int(),
      issueTitle: eventName,
      assignee: eventName,
      ticketId: z.string().nullable(),
    }),
  }),
  z.object({
    ...platformEventBase,
    kind: z.literal("job_finished"),
    payload: z.object({
      jobId: z.string(),
      jobKind: JobKindSchema,
      ticketId: z.string(),
      status: z.enum(["done", "failed", "cancelled"]),
      result: z.enum(["success", "needs_info", "failed"]).nullable(),
      summary: eventText.nullable(),
    }),
  }),
]);

const RelayPlatformEventSchema = z.object({
  type: z.literal("relay_platform_event"),
  event: PlatformEventSchema,
});

export const TeamMemoryItemSchema = z.object({
  id: z.string().min(1),
  title: z.string().max(TEAM_MEMORY_LIMITS.title),
  body: z.string().max(TEAM_MEMORY_LIMITS.body),
  scope: z.enum(["repo", "team", "org"]),
  updatedAt: z.number(),
  kind: z.enum(KNOWLEDGE_KINDS).optional(),
  layer: z.enum(TEAM_MEMORY_LAYERS).optional(),
  visibility: z.enum(KNOWLEDGE_VISIBILITIES).optional(),
});

const RelayTeamMemorySchema = z.object({
  type: z.literal("relay_team_memory"),
  sessionId: z.string(),
  orgId: z.string(),
  repoFullName: z.string().max(200),
  entries: z.array(TeamMemoryItemSchema).max(TEAM_MEMORY_LIMITS.syncMax),
});

const RelayMemorySearchResultSchema = z.object({
  type: z.literal("relay_memory_search_result"),
  requestId: z.string(),
  entries: z.array(TeamMemoryItemSchema).max(TEAM_MEMORY_LIMITS.searchMax),
  error: z.string().nullable(),
});

const RelayMemoryProposeResultSchema = z.object({
  type: z.literal("relay_memory_propose_result"),
  requestId: z.string(),
  proposalId: z.string().nullable(),
  error: z.string().nullable(),
  status: z.enum(["active", "pending"]).nullable().optional(),
});

/** An answer from the web. Option and text values are capped like the relay caps them. */
export const AttentionAnswerSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("allow") }),
  z.object({ type: z.literal("deny"), reason: z.string().max(LIVE_SESSION_LIMITS.text).optional() }),
  z.object({ type: z.literal("option"), option: z.string().min(1).max(LIVE_SESSION_LIMITS.option) }),
  z.object({ type: z.literal("text"), text: z.string().min(1).max(LIVE_SESSION_LIMITS.text) }),
]);

const RelayAnswerAttentionSchema = z.object({
  type: z.literal("relay_answer_attention"),
  sessionId: z.string().min(1).max(LIVE_SESSION_LIMITS.id),
  requestId: z.string().min(1).max(LIVE_SESSION_LIMITS.id),
  answer: AttentionAnswerSchema,
  answeredBy: z.object({ uid: z.string(), name: z.string().nullable() }),
});

export const RelayToCliMsgSchema = z.discriminatedUnion("type", [
  RelayAuthOkSchema,
  RelayAuthFailSchema,
  RelayInputSchema,
  RelayResizeSchema,
  RelayViewerJoinedSchema,
  RelayViewerLeftSchema,
  RelayCreateSessionSchema,
  RelayPingSchema,
  RelayViewerPublicKeySchema,
  RelayEncryptedInputSchema,
  RelayBrowseDirSchema,
  RelayBrowseFilesSchema,
  RelayStartPlanningSchema,
  RelayStartInteractivePlanningSchema,
  RelayStartImplementationSchema,
  RelayRequestChangesSchema,
  RelayCloseSessionSchema,
  RelayRequestGitInfoSchema,
  RelayListDriversSchema,
  RelayRepoDetectedSchema,
  RelaySessionRegisterRefusedSchema,
  RelayUserSettingsSchema,
  RelayRunJobSchema,
  RelayCancelJobSchema,
  RelayPlatformEventSchema,
  RelayTeamMemorySchema,
  RelayMemorySearchResultSchema,
  RelayMemoryProposeResultSchema,
  RelayAnswerAttentionSchema,
]);
