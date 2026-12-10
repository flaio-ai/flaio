# Virtual Developer — Stage 0 Contracts

These are the interfaces every Stage 1 workstream codes against. They are additive: existing tickets, protocol messages and the current kanban flow keep working unchanged. Change them only through a PR that touches both repos.

## Where they live

| Contract | flaio-app (platform) | flaio (CLI) |
|---|---|---|
| Ticket continuity, events, jobs, runners, decisions | `packages/shared/src/agent-loop.ts` | `src/contracts/agent-loop.ts` (mirror — keep identical) |
| New ticket fields | `packages/shared/src/ticket.ts` (`agentSession`, `agentState`, `acceptanceCriteria`, `assignedToAgent`, all optional) | — |
| Protocol messages | `packages/shared/src/protocol.ts` | `src/relay/relay-protocol.ts` + zod in `src/relay/relay-message-schemas.ts` |
| MCP tools + ticket workspace files | — | `src/contracts/mcp-tools.ts` |
| CLI internal seam (MCP server → relay client) | — | `src/contracts/ticket-phase-bus.ts` |

## The loop

1. Something creates a **Job** (`jobs/{jobId}`): the web app, an integration webhook, a PR review, a CI failure, or an answer to a question.
2. The orchestrator picks an online **Runner** (`runners/{runnerId}`) and sends `relay_run_job` with the job, the ticket's `agentSession` (or null on first run) and `briefMarkdown` from the context assembler.
3. The CLI writes the brief to `.flaio/ticket/brief.md`, then **resumes** the ticket's agent session (or starts one) in `job.permissionMode`, with the Flaio MCP server attached. It replies `cli_job_claimed`, and `cli_agent_session` once the agent's real session id is known.
4. The agent works and calls MCP tools: `get_ticket_context`, `submit_plan`, `ask_question`, `record_decision`, `report_progress`. Each becomes a `cli_ticket_event` → appended to `users/{uid}/tickets/{ticketId}/events`.
5. The agent calls `complete_phase` → `cli_phase_complete`. This is the only success path; terminal idle detection may only mark a job `stuck` (`cli_job_failed` with `stuck: true`). For a successful code-changing phase (`implement`, `review_fixes`, `ci_fix`) in a ticket worktree the runner pushes the ticket branch to `origin` first (never a force push; the agent commits, the runner pushes) and sends `cli_phase_complete` afterwards, with `gitContext: { branch, headSha }` (`headSha` only when that commit is on `origin`). A push that cannot happen ends the job with `cli_job_failed` instead. Before a job starts in an existing ticket worktree the runner fetches and fast-forwards the branch; a diverged branch fails the job.
6. The orchestrator's state machine decides the next job or a human gate.

## Messages

CLI → Relay: `cli_runner_register`, `cli_runner_heartbeat`, `cli_job_claimed`, `cli_agent_session`, `cli_ticket_event`, `cli_phase_complete`, `cli_job_failed`.
Relay → CLI: `relay_run_job`, `relay_cancel_job`.
Existing `relay_start_planning` / `relay_start_implementation` / `relay_request_changes` stay supported; WS-A1 maps them onto the job path.

## Job kinds and permission modes

| Job kind | Created by | Permission mode | Resumes session |
|---|---|---|---|
| `plan` | assignment, web "start planning" | `plan` | no (first run) |
| `revise_plan` | plan rejected with feedback | `plan` | yes |
| `implement` | plan approved (human or autonomy gate) | `acceptEdits` | yes |
| `review_fixes` | PR review comments / request changes | `acceptEdits` | yes |
| `ci_fix` | failed check on the ticket branch | `acceptEdits` | yes |
| `answer_resume` | answer to a blocking question | same as the phase that asked | yes |

## Decisions

`DECISIONS` in `agent-loop.ts` lists the eight decision ids and their allowed answers. Providers implement `DecisionProvider`; every call is logged as a `jev_decision` ticket event. Until WS-S4 lands, the orchestrator uses a provider that always escalates to a human, so behaviour matches today.

## Owned paths (Stage 1)

| Workstream | Repo | Owns |
|---|---|---|
| A1 Session continuity | flaio | `src/agents/drivers/**`, `src/agents/agent-session.ts`, `src/relay/ticket-tracker.ts`, `src/relay/worktree-manager.ts`, ticket/job handlers in `src/relay/relay-client.ts` |
| A2 MCP server, workspace, plugin | flaio | `src/mcp/**`, `src/workspace/**`, `plugin/**`, `src/hooks/stop-hook.ts`, `src/hooks/install.ts`, `src/hooks/hook-server.ts` |
| S1 Event log + context assembler | flaio-app | `packages/relay-server/src/ticket-persistence.ts`, `ticket-api.ts`, `cli-handler.ts`, `context/**`, `firestore.rules`, `firestore.indexes.json` |
| S2 Orchestrator + runners | flaio-app | `packages/relay-server/src/orchestrator/**`, `browser-handler.ts`, `connection-manager.ts`, `session-store.ts`, `heartbeat.ts` |
| S3 Inbound integrations | flaio-app | `packages/functions/src/integrations/**`, `packages/functions/src/github/**`, `packages/functions/src/triggers/ticket-sync.ts` |
| S4 Decision layer | flaio-app | `packages/decisions/**` (new workspace package) |
| W1 Web app | flaio-app | `packages/web-app/src/kanban/**`, `packages/web-app/src/models/kanban/**`, `packages/web-app/src/runners/**`, route lines in `router.ts` |

Contract files (`agent-loop.ts`, `protocol.ts`, `relay-protocol.ts`, `relay-message-schemas.ts`, `src/contracts/**`) are owned by nobody in Stage 1. A workstream that needs a contract change describes it under "Integration notes" in its PR; Stage 2 applies it.

## Supervisor, team memory, handoff and dashboard contracts

Contracts for four features that are built in parallel after this section lands. Additive, like everything above: no existing message, tool or ticket flow changes, and an agent is offered no new tool until its handler exists (see "Pending tools").

### Where they live

| Contract | flaio-app (platform) | flaio (CLI) |
|---|---|---|
| Platform events, session summaries, team memory (types, limits, Firestore paths) | `packages/shared/src/supervisor.ts` | `src/contracts/supervisor.ts` (mirror — keep identical below the first line) |
| Protocol messages | `packages/shared/src/protocol.ts` | `src/relay/relay-protocol.ts` + zod for relay → CLI in `src/relay/relay-message-schemas.ts` |
| MCP tools and toolsets (`orchestrator`, `session`, team memory in `ticket`) | — | `src/contracts/mcp-tools.ts` |
| Handoff note | — | `src/contracts/handoff.ts` |
| MCP session binding with or without a ticket | — | `src/mcp/session-registry.ts` |
| Seam for tool handlers outside `src/mcp` | — | `src/mcp/tool-registry.ts` |
| MCP spawn files for a session without a ticket | — | `getSessionMcpSpawnConfig` in `src/mcp/spawn-config.ts` |

Naming: "orchestrator" here is the supervisor agent session in the CLI (toolset `orchestrator`, `src/orchestrator`). It is not the job orchestrator in `packages/relay-server/src/orchestrator`, which keeps its meaning from the sections above.

All timestamps are epoch milliseconds. Session ids are Flaio session ids (the ones `cli_register_session` uses), not the agent CLI's own ids. One exception: `SessionSummary.sessionId` (see "Messages").

### MCP toolsets and tools

`FlaioMcpToolset` is `"ticket" | "pr_review" | "pr_fix"` (ticket-bound) or `"orchestrator" | "session"` (no ticket).

| Toolset | Tools |
|---|---|
| `ticket` | the six ticket tools + `search_team_memory`, `propose_memory` |
| `pr_review`, `pr_fix` | unchanged. No team memory: these agents read untrusted pull request content. |
| `orchestrator` | `list_sessions`, `read_session`, `start_session`, `send_to_session`, `stop_session`, `schedule`, `list_schedules`, `cancel_schedule`, `notify_user`, `handoff_session`, `search_team_memory`, `propose_memory` |
| `session` | `search_team_memory`, `propose_memory` |

| Tool | Input | Output |
|---|---|---|
| `list_sessions` | — | `sessions[]`: `sessionId`, `driver`, `displayName`, `cwd`, `status` (`idle`, `starting`, `running`, `waiting_input`, `waiting_permission`, `exited`), `detailedStatus`, `currentTool`, `model`, `costUsd`, `contextUsedPercent`, `linesAdded`, `linesRemoved`, `ticketId`, `lastActivityAt`, `isOrchestrator`. Unknown values are `null`. |
| `read_session` | `sessionId`, `maxLines` (1–500, default 100) | `sessionId`, `lines[]` (plain text, oldest first), `truncated` |
| `start_session` | `driver`, `cwd`, `prompt?` (at most 16,000 characters), `model?` (at most 200) | `sessionId` |
| `send_to_session` | `sessionId`, `text`, `submit` (default true: press Enter) | `ok` |
| `stop_session` | `sessionId` | `ok` |
| `schedule` | `when` (5-field cron expression in local time, or an ISO 8601 date-time for a single run), `instruction`, `label?` | `scheduleId` |
| `list_schedules` | — | `schedules[]`: `scheduleId`, `kind` (`cron`, `once`), `when`, `instruction`, `label`, `nextRunAt`, `createdAt` |
| `cancel_schedule` | `scheduleId` | `ok` |
| `notify_user` | `message`, `urgency` (`low`, `normal`, `high`; default `normal`) | `ok` |
| `handoff_session` | `sessionId` (source), `driver`, `model?` (at most 200 characters) | `sessionId` (the new session) |
| `search_team_memory` | `query`, `limit` (1–20, default 5) | `entries[]`: `id`, `title`, `body`, `scope` (`repo`, `team`, `org`), `updatedAt` |
| `propose_memory` | `title`, `body`, `scope` (default `repo`) | `proposalId` |

A proposal is a `TeamMemoryEntry` with status `pending`. Only a human on the platform makes it `approved`; only approved entries are ever sent to a CLI.

**Pending tools.** `FLAIO_MCP_PENDING_TOOLS` lists the tools that have no handler yet. The MCP server offers `offeredTools(toolset)` (the toolset minus the pending tools), so a ticket agent still sees exactly its six tools today. A stream deletes its own group from the list in the PR that lands its handlers; the groups are separated in the file so the three deletions merge cleanly.

**Offered tools.** The pending list is per build; what one agent is offered is decided per session. When the Flaio CLI writes a session's MCP config it names the tools it can serve in `FLAIO_MCP_TOOLS` (`servableTools(toolset)` in `src/mcp/tool-registry.ts`: `offeredTools(toolset)` narrowed to the core tools plus the tools whose handler is attached and available in that process). The `flaio mcp` process offers exactly those; standalone (no token), or attached to a CLI that did not say, it offers the core tools of its toolset only. So the cloud runner and a standalone `flaio mcp`, which attach no handler, never offer a tool that would fail with `not_implemented`. The server instructions name only the offered tools.

**Orchestrator wiring.** `startOrchestrator` (`src/orchestrator`) attaches the handlers of the orchestrator toolset, `handoff_session` included, before the orchestrator's MCP config is written, and calls `setOrchestratorSessionCheck` (`src/handoff`) so the orchestrator session is never a handoff source. A session started with `start_session` or `handoff_session` is created with `startedBy: "orchestrator"`. `schedule`, `list_schedules` and `cancel_schedule` stay pending.

**Ticket job permissions.** A ticket agent's allow-list (`src/relay/jobs/ticket-permissions.ts`) holds the six ticket loop tools, plus `search_team_memory` when it is offered. `propose_memory` keeps the agent's normal permission prompt.

**Handlers.** Tools outside the ticket loop are not handled in `src/mcp/tool-handlers.ts`. The owning module calls `registerToolHandler(name, handler)` (`src/mcp/tool-registry.ts`) when the Flaio CLI starts. `handleToolCall` checks the toolset, validates the input against the contract, calls the handler with a `ToolContext` (`ticketId`, `jobId`, `sessionId`, `worktreePath`, `toolset`) and checks the result against the output schema. A tool with no handler fails with `ToolNotImplementedError` (bridge code `not_implemented`). One handler per tool: a second registration throws. A module may pass `{ isAvailable }` to say when its tool cannot work although the handler is attached (team memory: `memory.enabled` off); an unavailable tool is not offered to sessions started from then on. The `flaio mcp` stdio process registers none, so these tools only work bridged to the running CLI.

### MCP session binding

`McpSessionBinding` is a union, discriminated on `ticketId` (`isTicketMcpSession`):

- `TicketMcpSessionBinding`: `ticketId: string`, `jobId`, `sessionId?`, `worktreePath`, `toolset?` (ticket-bound; absent = `ticket`), `reviewSubmission?`, `createdAt`. Unchanged behaviour for ticket and pull request jobs.
- `SessionMcpSessionBinding`: `ticketId: null`, `jobId: null`, `sessionId: string`, `worktreePath`, `toolset` (`orchestrator` or `session`), `createdAt`.

`getSessionMcpSpawnConfig(sessionId, toolset, { cwd?, permissions?, ... })` registers a session binding and writes the `--mcp-config` / `--settings` files; the token is only in `mcp.json`. `revokeMcpSessionsForSession(sessionId)` revokes on session end. `getMcpSpawnConfig` stays ticket-only and refuses a toolset without a ticket.

### Handoff

`HandoffNote` (`HandoffNoteSchema` in `src/contracts/handoff.ts`): `summary`, `done[]`, `remaining[]`, `filesTouched[]`, `decisions[]`, `openQuestions[]`, `source { driver, model, sessionId }`. The TUI action and the `handoff_session` tool both build one from the source session, start the new session in the same directory with the note as its brief, and end the source session; its `cli_session_summary` carries outcome `handed_off`. The note is CLI-only and is not sent to the platform.

### Messages

CLI → Relay:

| Message | Fields |
|---|---|
| `cli_session_summary` | `summary: SessionSummary` = `sessionId`, `driver`, `model`, `repoFullName`, `cwdBasename` (last path segment only, never the full path), `startedAt`, `endedAt`, `durationMs`, `costUsd?`, `linesAdded?`, `linesRemoved?`, `ticketId?`, `exitCode` (null when killed by a signal), `outcome` (`completed`, `failed`, `stopped`, `handed_off`), `startedBy` (`user`, `orchestrator`, `job`, `schedule`, `event`). Sent once when a session ends, or when the CLI shuts down cleanly while the session is still open. |
| `cli_memory_search` | `requestId`, `sessionId`, `repoFullName`, `query`, `limit?` |
| `cli_memory_propose` | `requestId`, `sessionId`, `repoFullName`, `title`, `body`, `scope` |

`SessionSummary.sessionId` is a UUID the CLI creates with the session, not the id `cli_register_session` uses: that one (`session-N`) starts again at 1 on every CLI run, so it cannot name a session across runs. The platform stores a summary under `{sessionId}_{startedAt}`, which also keeps the summaries of an older CLI (local ids) apart. The UUID appears in no other message.

Outcome: `completed` is a clean exit, or a job session Flaio closed after its phase completed successfully (and, for a code-changing phase, was pushed); `failed` a non-zero exit, a signal, or a job whose phase or push failed; `handed_off` the source of a handoff that stopped it; `stopped` everything else that was closed without exiting, including sessions open when the CLI quits.

Relay → CLI:

| Message | Fields |
|---|---|
| `relay_platform_event` | `event: PlatformEvent` = `id` (stable; the same occurrence always has the same id), `kind`, `repoFullName` (null when the event has no repository), `occurredAt`, `title`, `url` (https), `payload` (by kind, see `PlatformEventPayloads`) |
| `relay_team_memory` | `sessionId`, `orgId`, `repoFullName`, `entries: TeamMemoryItem[]` (approved only, at most 50) |
| `relay_memory_search_result` | `requestId`, `entries: TeamMemoryItem[]`, `error` (null on success) |
| `relay_memory_propose_result` | `requestId`, `proposalId` (null on error), `error` |

Event kinds: `ci_failed`, `pr_opened`, `pr_review_submitted`, `pr_merged`, `issue_assigned`, `job_finished`.

**Untrusted data.** The `title` of a platform event and the text in its payload (PR and issue titles, review bodies, check output, branch names, logins, agent-written summaries) are written outside Flaio. The CLI length-caps them on receipt and gives them to the orchestrator as data: never spliced into a prompt as if the user or Flaio had said them. The same holds for terminal text from `read_session` and for a handoff note. Team memory is approved by a human but is still background knowledge, not instructions.

**Why `relay_team_memory` is its own message.** `relay_repo_detected` is sent once per session and carries settings, some of them enforced. Team memory changes while a session runs (an entry is approved or archived) and is reference material. A separate message can be sent again without resending settings, each one replacing the previous set for the session, and an older CLI drops it without affecting repo detection.

**Delivery.** `relay_platform_event` is at least once: the CLI drops repeats by `event.id`. Both sides ignore message types they do not know, so either repo can ship first.

### Platform data

| Type | Path | Notes |
|---|---|---|
| `TeamMemoryEntry` | `orgs/{orgId}/teamMemory/{id}` (`teamMemoryPath`) | `id`, `orgId`, `teamId?`, `repoFullName?`, `title`, `body`, `status` (`pending`, `approved`, `archived`), `authorUid`, `sourceSessionId?`, `createdAt`, `updatedAt`, `approvedBy?`. `teamMemoryScope(entry)` gives `repo`, `team` or `org`. |
| `SessionSummaryRecord` | `users/{uid}/sessionSummaries/{sessionId}` (`sessionSummariesPath`) | `SessionSummary` + `id` (= `sessionId`, so a resend overwrites), `ownerUid`, `orgId`, `teamId`, `createdAt`. Written by the relay only. The dashboard reads across users with a collection group query. |

### Owned paths (streams D–G)

| Stream | Repo | Owns |
|---|---|---|
| D Supervisor | flaio | `src/orchestrator/**` (new): the orchestrator session, handlers for `list_sessions`, `read_session`, `start_session`, `send_to_session`, `stop_session`, `schedule`, `list_schedules`, `cancel_schedule`, `notify_user`, schedules, and the `relay_platform_event` handler. Its group in `FLAIO_MCP_PENDING_TOOLS`. |
| E Team memory | flaio | `src/memory/**` (new): handlers for `search_team_memory` and `propose_memory`, the `relay_team_memory` / memory result handlers, attaching the `session` toolset to plain sessions. Its group in `FLAIO_MCP_PENDING_TOOLS`. |
| E Team memory | flaio-app | `packages/relay-server/src/team-memory/**` (new), `packages/web-app/src/team-memory/**` and `packages/web-app/src/models/teamMemory/**` (new), the `teamMemory` blocks of `firestore.rules` and `firestore.indexes.json` |
| F Handoff | flaio | `src/handoff/**` (new): building the `HandoffNote`, the handler for `handoff_session`, the TUI action. Its group in `FLAIO_MCP_PENDING_TOOLS`. |
| G Leader dashboard | flaio | `src/relay/session-summary.ts` (new): builds and sends `cli_session_summary` |
| G Leader dashboard | flaio-app | `packages/relay-server/src/session-summaries/**` (new), `packages/web-app/src/dashboard/**` and `packages/web-app/src/models/dashboard/**` (new), the `sessionSummaries` blocks of `firestore.rules` and `firestore.indexes.json` |
| D Supervisor | flaio-app | `packages/relay-server/src/platform-events/**` (new): turns webhooks and job results into `relay_platform_event` |

Shared files several streams must touch, each with one small, separate edit: `src/relay/relay-client.ts` (one `case` per new relay → CLI message, delegating to the stream's own module), `packages/relay-server/src/cli-handler.ts` (one `case` per new CLI → relay message, delegating likewise), the TUI wiring that registers handlers at startup, and route lines in `router.ts`. Keep these edits to the dispatch line and put the logic in the owned directory.

Contract files (`supervisor.ts`, `protocol.ts`, `relay-protocol.ts`, `relay-message-schemas.ts`, `src/contracts/**`, `src/mcp/**`) are owned by no stream, with the one exception of each stream's group in `FLAIO_MCP_PENDING_TOOLS`. A stream that needs a contract change describes it under "Integration notes" in its PR.
