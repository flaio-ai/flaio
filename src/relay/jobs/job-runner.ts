// ---------------------------------------------------------------------------
// JobRunner — the single path every ticket run goes through (WS-A1)
//
// relay_run_job (and the legacy relay_start_* / relay_request_changes, mapped
// in legacy-mapper.ts) → resolve worktree → write .flaio/ticket/brief.md →
// resume the ticket's agent session (or start one with a preset id) in the
// job's permission mode with the Flaio MCP server attached → report
// cli_job_claimed / cli_agent_session → forward TicketPhaseBus events as
// cli_ticket_event / cli_phase_complete.
//
// Success only comes from complete_phase. Terminal idleness can only produce
// cli_job_failed { stuck: true } after a configurable timeout.
//
// Code-changing jobs in a dedicated ticket worktree (when `ticketGit` is
// wired): the ticket branch is fetched and fast-forwarded before the agent
// starts, and after complete_phase(success) the runner pushes it to origin and
// reports the pushed head in cli_phase_complete.gitContext. The agent commits,
// Flaio pushes; a failed push ends the job with cli_job_failed.
// ---------------------------------------------------------------------------

import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { stripAnsi } from "../../strip-ansi.js";
import { isPrJobKind, type Job, type JobKind, type TicketAgentSession, type TicketEventPayloads } from "../../contracts/agent-loop.js";
import type { SessionOutcome } from "../../contracts/supervisor.js";
import { TICKET_WORKSPACE_DIR, TICKET_WORKSPACE_FILES, type FlaioMcpToolName } from "../../contracts/mcp-tools.js";
import { ticketPhaseBus, type TicketPhaseBus, type TicketPhaseBusEvents } from "../../contracts/ticket-phase-bus.js";
import { isSafeAgentArg, type AgentStatus, type BaseDriver, type TicketSpawnConfig } from "../../agents/drivers/base-driver.js";
import type { AgentSessionInfo } from "../../agents/agent-session.js";
import {
  DEFAULT_DRIVER_NAME,
  type CliJobClaimedMsg,
  type CliToRelayMsg,
  type RelayCancelJobMsg,
  type RelayRequestChangesMsg,
  type RelayRunJobMsg,
} from "../relay-protocol.js";
import { branchSafeKey, type TicketBranchNaming } from "../ticket-branch.js";
import type { TicketTracker } from "../ticket-tracker.js";
import { makeDebugLog } from "../../connectors/debug.js";
import {
  defaultTicketWorkspace,
  noMcpSpawnConfig,
  type McpSpawnConfig,
  type McpSpawnConfigProvider,
  type TicketWorkspaceWriter,
} from "./job-seams.js";
import type { JobAgentSession, ResolvedWorktree } from "./job-host.js";
import { buildJobPrompt, isPlanKind } from "./job-prompts.js";
import { PrJobRunner, type PrJobOptions } from "./pr-job-runner.js";
import { describeTicketPush, type TicketBranchState, type TicketGitOps } from "./ticket-git.js";
import { isCodeChangingJob, ticketAgentPermissions } from "./ticket-permissions.js";
import {
  isLegacyJobId,
  mapRequestChanges,
  RESUME_KINDS,
  synthesizeLegacyJob,
  type LegacyRunContext,
  type RunJobOptions,
} from "./legacy-mapper.js";

export type { JobAgentSession, ResolvedWorktree } from "./job-host.js";

const debugLog = makeDebugLog("jobs");

export interface JobRunnerDeps {
  send(msg: CliToRelayMsg): void;
  /** Expand ~ and validate the requested project dir (throws when not allowed). */
  resolveCwd(cwd: string): string;
  resolveWorktree(resolvedCwd: string, ticketId: string, useWorktree: boolean, naming: TicketBranchNaming): Promise<ResolvedWorktree>;
  getDriver(name: string): BaseDriver | undefined;
  /** Create (but do not start) a PTY-hosted agent session. */
  createSession(driverName: string, cwd: string, opts: { print: boolean; forOrchestrator?: boolean }): JobAgentSession | null;
  getSession(sessionId: string): JobAgentSession | null;
  closeSession(sessionId: string): void;
  /**
   * Say how a job's session ends, for its session summary (see
   * markSessionOutcome in ../session-summary.ts). After complete_phase the
   * agent stays open and Flaio closes it later (the next job, a cancel, the
   * CLI quitting): without this the summary would say `stopped`. `null`
   * removes the mark when the session is given new work.
   */
  markSessionOutcome?(sessionId: string, outcome: SessionOutcome | null): void;
  /** Called after spawn: set session meta / register with the relay. */
  announceSession(session: JobAgentSession, meta: { interactive: boolean; command: string; jobId?: string; ticketId?: string }): void;
  tracker: TicketTracker;
  bus?: TicketPhaseBus;
  workspace?: TicketWorkspaceWriter;
  getMcpSpawnConfig?: McpSpawnConfigProvider;
  /** Idle time before a job is reported stuck. */
  idleTimeoutMs?: () => number;
  idleCheckIntervalMs?: number;
  /** Safety timeout for print-mode runs (legacy planning). */
  printTimeoutMs?: number;
  /** A resumed agent that exits non-zero within this window is retried as a fresh session. */
  resumeFailWindowMs?: number;
  now?: () => number;
  uuid?: () => string;
  /** Pull request jobs (pr_review / pr_fix): where to find clones, timeouts, git seams. */
  prJobs?: PrJobOptions;
  /**
   * Git for ticket jobs that run in a dedicated ticket worktree: fetch /
   * fast-forward the ticket branch before the agent starts, push it after a
   * successful code-changing phase. Unset: no git is run for ticket jobs and
   * cli_phase_complete carries only the branch name (the pre-push behaviour).
   */
  ticketGit?: TicketGitOps;
  /**
   * The tools this process offers a ticket agent (servableTools("ticket") of
   * src/mcp/tool-registry.ts), read when a job starts. Decides which read-only
   * tools beyond the ticket loop are pre-allowed (search_team_memory when team
   * memory is on). Unset: the ticket loop tools only.
   */
  offeredTicketTools?: () => readonly FlaioMcpToolName[];
}

interface RunContext {
  msg: RelayRunJobMsg;
  options: RunJobOptions;
  driver: BaseDriver;
  driverName: string;
  resolvedCwd: string;
  workdir: string;
  branchName: string | null;
  /** The worktree's branch as cli_job_claimed reports it; empty for a job outside a ticket worktree. */
  claimedBranch: Pick<CliJobClaimedMsg, "branchName">;
  mcp: McpSpawnConfig | undefined;
  /** mcp.dispose() already called (shared by a fast-fail retry of the same job). */
  mcpReleased?: boolean;
  runnerId: string;
  /** Ticket branch pinned before the agent started (set when the runner pushes it afterwards). */
  git?: TicketBranchState;
}

/** Ticket event kinds the runner forwards as cli_ticket_event (phase completion has its own message). */
export type ForwardedTicketEventKind = "plan_submitted" | "question_asked" | "decision_recorded" | "progress_reported";

interface ActiveRun {
  ctx: RunContext;
  job: Job;
  ticketId: string;
  legacy?: LegacyRunContext;
  session: JobAgentSession;
  agentSession: TicketAgentSession | null;
  resumed: boolean;
  spawnedAt: number;
  /** Ended (phase complete, failed, cancelled, superseded) — no further end messages. */
  finished: boolean;
  submittedPlan?: { steps: string[]; risks: string[]; files: string[]; markdown: string };
  idleSince: number | null;
  lastActivityAt: number;
  stuckReported: boolean;
  rawChunks: string[];
  rawSize: number;
  disposers: (() => void)[];
  /** Ends the run when its PTY session has disappeared without an exit event. */
  exitCheck?: () => void;
  /** Earlier job ids of a reopened run (MCP events may still carry them). */
  aliases: Set<string>;
}

const IDLE_STATES: ReadonlySet<AgentStatus> = new Set(["waiting_input", "waiting_permission", "idle"]);
const RAW_OUTPUT_MAX = 2 * 1024 * 1024;
const DEFAULT_IDLE_TIMEOUT_MS = 20 * 60 * 1000;
/** How many finished job attempts to remember for duplicate relay_run_job detection. */
const FINISHED_JOBS_MAX = 1000;
/** For how many of the most recent of them the job-ending message is kept (it can carry a whole plan). */
export const FINISHED_OUTCOMES_MAX = 100;

/** The message that ends a relay job. */
type JobEndMsg = Extract<CliToRelayMsg, { type: "cli_phase_complete" | "cli_job_failed" }>;

/** A dispatch attempt: retries re-send the same job id with attempts + 1. */
function jobAttemptKey(job: Pick<Job, "id" | "attempts">): string {
  return `${job.id}#${job.attempts}`;
}

export class JobRunner {
  private runs = new Map<string, ActiveRun>();
  /** runJob calls still in their async setup, per ticket (newest wins; cancellable). */
  private pending = new Map<string, { token: number; jobId: string; attemptKey: string }>();
  /** Job attempts that ended in this process (insertion-ordered, bounded). */
  private finishedJobs = new Set<string>();
  /** Job-ending message sent for the most recent finished attempts (insertion-ordered, bounded). */
  private finishedOutcomes = new Map<string, JobEndMsg>();
  /** Runs pushing their branch after complete_phase, by job id: still active for the relay, cancellable. */
  private publishing = new Map<string, AbortController>();
  private reopenSeq = 0;
  private pendingSeq = 0;
  private workspace: TicketWorkspaceWriter;
  private getMcpSpawnConfig: McpSpawnConfigProvider;
  private readonly bus: TicketPhaseBus;
  private busDisposers: (() => void)[] = [];
  private readonly now: () => number;
  private readonly uuid: () => string;
  /** pr_review / pr_fix jobs: their own runs, keyed by review id, never in the TicketTracker. */
  private readonly prJobs: PrJobRunner;

  constructor(private readonly deps: JobRunnerDeps) {
    this.workspace = deps.workspace ?? defaultTicketWorkspace;
    this.getMcpSpawnConfig = deps.getMcpSpawnConfig ?? noMcpSpawnConfig;
    this.bus = deps.bus ?? ticketPhaseBus;
    this.now = deps.now ?? Date.now;
    this.uuid = deps.uuid ?? randomUUID;
    this.prJobs = new PrJobRunner({
      send: (msg) => deps.send(msg),
      sendJobEnd: (job, msg) => this.sendJobEnd(job, msg),
      rememberFinished: (job) => this.rememberFinished(job, false),
      getDriver: (name) => deps.getDriver(name),
      createSession: (driverName, cwd, opts) => deps.createSession(driverName, cwd, opts),
      getSession: (id) => deps.getSession(id),
      closeSession: (id) => deps.closeSession(id),
      markSessionOutcome: (id, outcome) => deps.markSessionOutcome?.(id, outcome),
      announceSession: (session, meta) => deps.announceSession(session, meta),
      workspace: () => this.workspace,
      mcpProvider: () => this.getMcpSpawnConfig,
      runnerId: (job) => job.runnerId ?? deps.tracker.getRunnerId(),
      candidateCwds: () => deps.prJobs?.candidateCwds?.() ?? deps.tracker.getTrackedProjectCwds(),
      now: () => this.now(),
      uuid: () => this.uuid(),
      options: deps.prJobs,
    });
    this.attachBus();
  }

  // -------------------------------------------------------------------------
  // Integration seams (WS-A2)
  // -------------------------------------------------------------------------

  setTicketWorkspace(workspace: TicketWorkspaceWriter): void {
    this.workspace = workspace;
  }

  setMcpSpawnConfigProvider(provider: McpSpawnConfigProvider): void {
    this.getMcpSpawnConfig = provider;
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /** PTY session id of the active run for a ticket, if any. */
  getActiveSessionId(ticketId: string): string | null {
    return this.runs.get(ticketId)?.session.id ?? null;
  }

  /** PTY session id of the active pull request run for a review id, if any. */
  getActivePrSessionId(reviewId: string): string | null {
    return this.prJobs.getActiveSessionId(reviewId);
  }

  /** Jobs this process is working on (setting up or running) — for runner heartbeats. */
  activeJobCount(): number {
    let n = this.pending.size + this.prJobs.activeJobCount() + this.publishing.size;
    for (const run of this.runs.values()) if (!run.finished) n++;
    return n;
  }

  /**
   * Ids of the relay jobs this process is working on (setting up or running),
   * sent with the runner registration and heartbeats: the relay fails a job it
   * holds for this runner that is not listed (CLI restarted, result lost). A
   * job reported stuck stays listed while its agent is alive. Legacy runs have
   * no relay job.
   */
  activeJobIds(): string[] {
    const ids = new Set<string>();
    for (const p of this.pending.values()) {
      if (!isLegacyJobId(p.jobId)) ids.add(p.jobId);
    }
    for (const run of this.runs.values()) {
      if (!run.finished && !run.legacy && !isLegacyJobId(run.job.id)) ids.add(run.job.id);
    }
    for (const id of this.prJobs.activeJobIds()) ids.add(id);
    // A job whose branch is being pushed has not reported its outcome yet.
    for (const id of this.publishing.keys()) ids.add(id);
    return [...ids];
  }

  /** True while a job for the ticket is setting up or its agent is still attached. */
  isTicketBusy(ticketId: string): boolean {
    return this.pending.has(ticketId) || this.runs.has(ticketId);
  }

  /**
   * Run a job for a ticket. Returns the PTY session id hosting the agent, or
   * null when the run could not start (failure already reported).
   */
  async runJob(msg: RelayRunJobMsg, options: RunJobOptions = {}): Promise<string | null> {
    const { job, ticket } = msg;
    const tracker = this.deps.tracker;

    if (!options.legacy) {
      const duplicate = this.handleDuplicate(msg);
      if (duplicate !== undefined) return duplicate;
    }

    // Driver and model become agent CLI arguments: refuse anything that could
    // be read as a flag before any setup (drivers check again when building argv).
    const badArg =
      (ticket.driverName && !isSafeAgentArg(ticket.driverName) && "driver") ||
      (ticket.model && !isSafeAgentArg(ticket.model) && "model");
    if (badArg) {
      if (isPrJobKind(job.kind)) {
        this.rememberFinished(job, false);
        this.sendJobEnd(job, { type: "cli_job_failed", jobId: job.id, ticketId: ticket.id || job.ticketId, error: `The job names an invalid ${badArg}` });
      } else {
        this.reportStartFailure(job, options.legacy, `The job names an invalid ${badArg}`);
      }
      return null;
    }

    // Pull requests: pr_review / pr_fix run on their own path (PR checkout,
    // headless agent, submit_review / push) and never touch ticket state.
    if (isPrJobKind(job.kind)) return this.prJobs.run(msg);

    // A newer runJob (or a cancel) for the same ticket while this one is still
    // awaiting setup makes this one stale: it must not spawn a second agent.
    const token = ++this.pendingSeq;
    this.pending.set(ticket.id, { token, jobId: job.id, attemptKey: jobAttemptKey(job) });
    const stale = (): boolean => {
      if (this.pending.get(ticket.id)?.token === token) return false;
      debugLog(`jobs: job ${job.id} superseded or cancelled during setup (ticket ${ticket.id})`);
      return true;
    };
    const release = () => {
      if (this.pending.get(ticket.id)?.token === token) this.pending.delete(ticket.id);
    };

    let resolvedCwd: string;
    try {
      resolvedCwd = this.deps.resolveCwd(ticket.cwd);
    } catch (err) {
      release();
      this.reportStartFailure(job, options.legacy, errMessage(err));
      return null;
    }

    const driverName = ticket.driverName || DEFAULT_DRIVER_NAME;
    const driver = this.deps.getDriver(driverName);
    if (!driver) {
      release();
      this.reportStartFailure(job, options.legacy, `Driver "${driverName}" not found`);
      return null;
    }

    let wt: ResolvedWorktree;
    try {
      wt = await this.deps.resolveWorktree(resolvedCwd, ticket.id, ticket.useWorktree, { key: ticket.key, title: ticket.title, branch: ticket.branch, pushedHead: ticket.pushedHead });
    } catch (err) {
      if (stale()) return null;
      release();
      this.reportStartFailure(job, options.legacy, `Worktree setup failed: ${errMessage(err)}`);
      return null;
    }
    if (stale()) return null;
    const workdir = wt.effectiveCwd;

    // One agent per ticket: a new job supersedes whatever is still running.
    this.supersede(ticket.id);

    // Ticket branch: fetch and fast-forward before the agent starts (never
    // while the superseded agent could still be writing), and pin what the
    // push after the phase needs. Legacy runs keep their pre-push behaviour.
    let git: TicketBranchState | undefined;
    if (this.deps.ticketGit && !options.legacy && wt.worktreePath && wt.branchName) {
      try {
        git = await this.deps.ticketGit.prepare(wt.worktreePath, wt.branchName);
      } catch (err) {
        if (stale()) return null;
        release();
        this.reportStartFailure(job, options.legacy, `Ticket branch sync failed: ${errMessage(err)}`);
        return null;
      }
      if (stale()) return null;
    }

    await this.prepareWorkspace(workdir, ticket.id, job.id, msg.briefMarkdown, options.briefMode ?? "replace");
    if (stale()) return null;
    if (job.kind === "answer_resume") await this.recordAnswer(workdir, job);
    if (stale()) return null;

    const prevEntry = tracker.get(ticket.id);
    tracker.upsert(ticket.id, {
      ticketTitle: ticket.title || prevEntry?.ticketTitle || "",
      originalCwd: resolvedCwd,
      worktreePath: wt.worktreePath ?? prevEntry?.worktreePath ?? null,
      branchName: wt.branchName ?? prevEntry?.branchName ?? null,
      driverName,
      model: ticket.model,
      useWorktree: ticket.useWorktree,
      lastJobKind: job.kind,
    });

    let mcp: McpSpawnConfig | undefined;
    try {
      // Always bind the MCP session to the directory the agent runs in.
      // Legacy runs keep their settings file as it was (no permission rules).
      mcp = await this.getMcpSpawnConfig(ticket.id, job.id, {
        worktreePath: workdir,
        ...(options.legacy
          ? {}
          : {
              permissions: ticketAgentPermissions(job, {
                flaioPushes: !!git && isCodeChangingJob(job),
                branchName: wt.branchName,
                offeredTools: this.deps.offeredTicketTools?.(),
              }),
            }),
      });
    } catch (err) {
      debugLog(`jobs: getMcpSpawnConfig failed for ${ticket.id}: ${errMessage(err)}`);
    }
    if (stale()) {
      safeDispose(mcp);
      return null;
    }
    release();
    // Nothing awaits between here and spawnRun registering the run, but a run
    // registered by another path in the meantime is superseded all the same.
    this.supersede(ticket.id);

    const ctx: RunContext = {
      msg,
      options,
      driver,
      driverName,
      resolvedCwd,
      workdir,
      branchName: wt.branchName ?? prevEntry?.branchName ?? null,
      claimedBranch: wt.worktreePath && wt.branchName ? { branchName: wt.branchName } : {},
      mcp,
      runnerId: job.runnerId ?? tracker.getRunnerId(),
      ...(git ? { git } : {}),
    };
    return this.spawnRun(ctx, false);
  }

  /** Send the claims of running jobs that came with a handoff block again (after a reconnect). */
  repeatHandoffClaims(): void {
    [...this.runs.values()]
      .filter((run) => !run.finished && !run.legacy && run.ctx.options.handoffReport)
      .forEach((run) => this.handleDuplicate(run.ctx.msg));
  }

  /** relay_cancel_job: stop the agent for that job. */
  cancelJob(msg: RelayCancelJobMsg): boolean {
    if (this.prJobs.cancel(msg)) return true;
    const pending = this.pending.get(msg.ticketId);
    if (pending && pending.jobId === msg.jobId) {
      // Still setting up: drop it so it never spawns.
      debugLog(`jobs: cancelling ${msg.jobId} during setup: ${msg.reason}`);
      this.pending.delete(msg.ticketId);
      this.deps.tracker.updateStatus(msg.ticketId, "cancelled");
      return true;
    }
    // Pushing after complete_phase: stop the push; its outcome is not reported.
    const publish = this.publishing.get(msg.jobId);
    publish?.abort();
    const run = this.runs.get(msg.ticketId);
    if (!run || run.job.id !== msg.jobId) {
      if (publish) {
        debugLog(`jobs: cancelling ${msg.jobId} while pushing: ${msg.reason}`);
        this.deps.tracker.updateStatus(msg.ticketId, "cancelled");
        return true;
      }
      debugLog(`jobs: cancel for unknown job ${msg.jobId} (ticket ${msg.ticketId})`);
      return false;
    }
    debugLog(`jobs: cancelling ${msg.jobId}: ${msg.reason}`);
    this.markFinished(run);
    this.deps.tracker.updateStatus(run.ticketId, "cancelled");
    this.deps.tracker.setActiveJob(run.ticketId, null);
    this.endRun(run);
    this.runs.delete(run.ticketId);
    this.deps.tracker.clearSession(run.ticketId, run.session.id);
    this.deps.closeSession(run.session.id);
    this.releaseMcp(run.ctx);
    return true;
  }

  /**
   * relay_request_changes: type the feedback into the live agent when there is
   * one; otherwise resume the ticket's agent session with the feedback.
   */
  async requestChanges(msg: RelayRequestChangesMsg): Promise<"written" | "resumed" | "unknown"> {
    const tracker = this.deps.tracker;
    const ptyId = this.getActiveSessionId(msg.ticketId) ?? tracker.getSessionForTicket(msg.ticketId);
    const live = ptyId ? this.deps.getSession(ptyId) : null;
    if (live && live.status !== "exited") {
      const run = this.runs.get(msg.ticketId);
      if (run && run.finished && run.session.id === live.id) {
        // The agent already completed its phase: reopen completion tracking so
        // the revised plan / fixes are reported again.
        await this.reopenRun(run, msg);
      } else if (run) {
        run.lastActivityAt = this.now();
        run.stuckReported = false;
      }
      live.write(msg.feedback + "\n");
      return "written";
    }

    const mapped = mapRequestChanges(msg, tracker.get(msg.ticketId), this.now());
    if (!mapped) {
      debugLog(`jobs: request_changes for unknown ticket ${msg.ticketId}`);
      this.deps.send({
        type: "cli_ticket_status",
        ticketId: msg.ticketId,
        sessionId: msg.sessionId,
        status: "error",
        message: "This runner has no session for the ticket; start the phase again.",
      });
      return "unknown";
    }
    await this.runJob(mapped.msg, mapped.options);
    return "resumed";
  }

  /** Detach from the bus and stop timers (relay shutdown). Agents keep running. */
  /** Resolves once finished PR jobs are fully cleaned up (see PrJobRunner.whenSettled). */
  whenSettled(): Promise<void> {
    return this.prJobs.whenSettled();
  }

  dispose(): void {
    for (const d of this.busDisposers) d();
    this.busDisposers = [];
    this.prJobs.dispose();
    for (const run of this.runs.values()) {
      this.endRun(run);
      // Agents keep running; still revoke their MCP session once they exit.
      this.watchExit(run, () => this.releaseMcp(run.ctx));
    }
    this.runs.clear();
  }

  // -------------------------------------------------------------------------
  // Duplicates, answers, reopening
  // -------------------------------------------------------------------------

  /**
   * relay_run_job for a job attempt this process already has: never run it
   * twice. A running attempt is claimed again; a finished one gets its
   * job-ending message again. Returns undefined when the message is not a
   * duplicate.
   */
  private handleDuplicate(msg: RelayRunJobMsg): string | null | undefined {
    const { job, ticket } = msg;
    const key = jobAttemptKey(job);
    if (isPrJobKind(job.kind)) {
      const pr = this.prJobs.duplicate(msg);
      if (pr !== undefined) return pr;
    } else if (this.pending.get(ticket.id)?.attemptKey === key) {
      debugLog(`jobs: duplicate relay_run_job ${job.id} (still setting up) — ignored`);
      return null;
    }
    const run = isPrJobKind(job.kind) ? undefined : this.runs.get(ticket.id);
    if (run && !run.finished && jobAttemptKey(run.job) === key) {
      debugLog(`jobs: duplicate relay_run_job ${job.id} (running) — re-sending cli_job_claimed`);
      this.deps.send({
        type: "cli_job_claimed",
        ...handoffClaim(run.ctx.options),
        jobId: job.id,
        ticketId: ticket.id,
        runnerId: run.ctx.runnerId,
        sessionId: run.session.id,
        ...run.ctx.claimedBranch,
      });
      return run.session.id;
    }
    if (this.finishedJobs.has(key)) {
      // The relay dispatched this attempt again, so it never got its outcome
      // (a claim released after a disconnect keeps the attempt number). Without
      // a reply the job would sit claimed.
      const outcome = this.finishedOutcomes.get(key);
      if (outcome) {
        debugLog(`jobs: duplicate relay_run_job ${job.id} (already finished) — re-sending ${outcome.type}`);
        this.deps.send(outcome);
      } else {
        debugLog(`jobs: duplicate relay_run_job ${job.id} (already finished, nothing was reported) — ignored`);
      }
      return null;
    }
    return undefined;
  }

  /** Send the message that ends a relay job and keep it for a duplicate dispatch of the same attempt. */
  private sendJobEnd(job: Job, msg: JobEndMsg): void {
    const key = jobAttemptKey(job);
    this.finishedOutcomes.delete(key);
    this.finishedOutcomes.set(key, msg);
    while (this.finishedOutcomes.size > FINISHED_OUTCOMES_MAX) {
      const oldest = this.finishedOutcomes.keys().next().value;
      if (oldest === undefined) break;
      this.finishedOutcomes.delete(oldest);
    }
    this.deps.send(msg);
  }

  private rememberFinished(job: Job, legacy: boolean): void {
    if (legacy) return;
    const key = jobAttemptKey(job);
    this.finishedJobs.delete(key);
    this.finishedJobs.add(key);
    while (this.finishedJobs.size > FINISHED_JOBS_MAX) {
      const oldest = this.finishedJobs.values().next().value;
      if (oldest === undefined) break;
      this.finishedJobs.delete(oldest);
    }
  }

  /** Mark a run ended: no further end messages for its job. */
  private markFinished(run: ActiveRun): void {
    if (run.finished) return;
    run.finished = true;
    this.rememberFinished(run.job, !!run.legacy);
    this.deps.tracker.markJobFinished(run.ticketId, this.now());
  }

  /** Revoke the run's MCP session token and remove its temp files (once). */
  private releaseMcp(ctx: RunContext): void {
    if (ctx.mcpReleased) return;
    ctx.mcpReleased = true;
    safeDispose(ctx.mcp);
  }

  /** answer_resume: record the answer (job prompt) in questions.md. */
  private async recordAnswer(workdir: string, job: Job): Promise<void> {
    const text = job.prompt?.trim();
    if (!text || !this.workspace.recordAnswer) return;
    try {
      const questionId = await this.workspace.recordAnswer(workdir, { text, jobId: job.id });
      debugLog(`jobs: answer for ${job.ticketId} recorded under ${questionId ?? "?"}`);
    } catch (err) {
      debugLog(`jobs: recording answer failed in ${workdir}: ${errMessage(err)}`);
    }
  }

  /**
   * request_changes typed into a live agent whose phase already completed:
   * reopen the run under a new internal job id so the next submit_plan /
   * complete_phase is forwarded (legacy: a second cli_plan_ready).
   */
  private async reopenRun(run: ActiveRun, msg: RelayRequestChangesMsg): Promise<void> {
    const tracker = this.deps.tracker;
    const planning = isPlanKind(run.job.kind);
    const kind: JobKind = planning ? "revise_plan" : "review_fixes";
    const now = this.now();
    const prevJobId = run.job.id;
    const job = synthesizeLegacyJob(run.ticketId, kind, run.job.permissionMode, msg.feedback, now + ++this.reopenSeq);
    debugLog(`jobs: reopening ${prevJobId} as ${job.id} for request_changes on ticket ${run.ticketId}`);

    run.aliases.add(prevJobId);
    run.job = job;
    run.legacy = {
      mode: planning ? "planning_interactive" : "implementation",
      iteration: tracker.get(run.ticketId)?.planIterations ?? (run.legacy?.iteration ?? 0) + 1,
      feedback: msg.feedback,
    };
    run.finished = false;
    // The session has new work: its earlier phase no longer says how it ends.
    this.deps.markSessionOutcome?.(run.session.id, null);
    run.submittedPlan = undefined;
    run.idleSince = null;
    run.lastActivityAt = now;
    run.stuckReported = false;
    run.ctx.mcp?.rebindJob?.(job.id);

    // Drop the post-completion exit watcher; wire the full run again.
    this.endRun(run);
    this.wireSession(run);

    tracker.upsert(run.ticketId, { status: planning ? "planning" : "implementing", lastJobKind: kind });
    tracker.setActiveJob(run.ticketId, { id: job.id, kind, legacy: true, startedAt: now });
    // Appending the change request starts a new phase for the Stop hook.
    await this.prepareWorkspace(run.ctx.workdir, run.ticketId, job.id, `## Change request\n\n${msg.feedback.trim()}\n`, "append");
    this.sendLegacyStatus(run, planning ? "planning" : "implementing");
  }

  // -------------------------------------------------------------------------
  // Spawning
  // -------------------------------------------------------------------------

  /** Pick the agent session to resume, or null for a fresh one. */
  private resumableSession(ctx: RunContext): TicketAgentSession | null {
    const { job, ticket } = ctx.msg;
    const local = this.deps.tracker.get(ticket.id);
    const candidate =
      ticket.agentSession ?? (RESUME_KINDS.has(job.kind) ? (local?.agentSession ?? null) : null);
    if (!candidate) return null;
    if (!ctx.driver.ticketCapabilities.resume) return null;
    if (candidate.driver !== ctx.driverName) {
      debugLog(`jobs: session ${candidate.id} belongs to ${candidate.driver}, not ${ctx.driverName} — fresh session`);
      return null;
    }
    if (candidate.runnerId && candidate.runnerId !== ctx.runnerId) {
      debugLog(`jobs: session ${candidate.id} lives on runner ${candidate.runnerId} — fresh session`);
      return null;
    }
    // Claude stores sessions per project dir: resuming from another cwd fails.
    const sameLocalSession = local?.agentSession?.id === candidate.id;
    if (sameLocalSession && local?.agentCwd && local.agentCwd !== ctx.workdir) {
      debugLog(`jobs: session ${candidate.id} was created in ${local.agentCwd}, job runs in ${ctx.workdir} — fresh session`);
      return null;
    }
    return candidate;
  }

  private async spawnRun(ctx: RunContext, forceFresh: boolean): Promise<string | null> {
    const { job, ticket } = ctx.msg;
    const { options, driver } = ctx;
    const tracker = this.deps.tracker;
    const legacy = options.legacy;
    const print = !!options.print;

    const prev = forceFresh ? null : this.resumableSession(ctx);
    const resume = !!prev;
    const presetId = !resume && driver.ticketCapabilities.presetSessionId ? this.uuid() : null;
    const hadPrevious = !!(ticket.agentSession ?? tracker.getAgentSession(ticket.id));
    const hasMcp = !!ctx.mcp?.mcpConfigPath && driver.ticketCapabilities.mcpConfig;

    const prompt = options.buildPrompt
      ? options.buildPrompt({ resumed: resume, branchName: ctx.branchName, hasMcp })
      : buildJobPrompt(job, {
          ticketId: ticket.id,
          ticketTitle: ticket.title,
          orchestratorNote: options.orchestratorNote,
          isWithoutPlan: isStartedWithoutPlan(options),
          resumed: resume,
          freshAfterPrevious: !resume && hadPrevious,
          hasMcp,
          branchName: ctx.branchName,
          ticketKey: branchSafeKey(ticket.key),
          flaioPushes: !!ctx.git && isCodeChangingJob(job),
        });

    const session = this.deps.createSession(ctx.driverName, ctx.workdir, { print, ...(options.parent ? { forOrchestrator: true } : {}) });
    if (!session) {
      this.releaseMcp(ctx);
      this.reportStartFailure(job, legacy, `Failed to create agent session (driver "${ctx.driverName}")`);
      return null;
    }

    const legacyStatus = legacy ? (legacy.mode === "implementation" ? "implementing" : "planning") : "running";
    tracker.upsert(ticket.id, { sessionId: session.id, status: legacyStatus });
    tracker.setActiveJob(ticket.id, { id: job.id, kind: job.kind, legacy: !!legacy, startedAt: this.now() });

    const run: ActiveRun = {
      ctx,
      job,
      ticketId: ticket.id,
      legacy,
      session,
      agentSession: null,
      resumed: resume,
      spawnedAt: this.now(),
      finished: false,
      idleSince: null,
      lastActivityAt: 0,
      stuckReported: false,
      rawChunks: [],
      rawSize: 0,
      disposers: [],
      aliases: new Set(),
    };
    this.runs.set(ticket.id, run);
    options.parent?.adopt(session.id);

    if (legacy) {
      this.deps.send({
        type: "cli_ticket_status",
        ticketId: ticket.id,
        sessionId: session.id,
        status: legacyStatus === "implementing" ? "implementing" : "planning",
        branchName: ctx.branchName ?? undefined,
      });
    } else {
      this.deps.send({
        type: "cli_job_claimed",
        ...handoffClaim(options),
        jobId: job.id,
        ticketId: ticket.id,
        runnerId: ctx.runnerId,
        sessionId: session.id,
        ...ctx.claimedBranch,
      });
    }

    this.wireSession(run);

    const env: Record<string, string> = {
      ...ctx.mcp?.env,
      FLAIO_TICKET_ID: ticket.id,
      FLAIO_JOB_ID: job.id,
      FLAIO_JOB_KIND: job.kind,
    };
    const appendSystemPrompt = ctx.msg.systemInstructions.filter((s) => s.trim()).join("\n\n") || undefined;

    let config: TicketSpawnConfig;
    try {
      config = await session.startTicket(
        {
          sessionId: prev ? prev.id : presetId,
          resume,
          permissionMode: job.permissionMode,
          prompt,
          model: ticket.model,
          mcpConfigPath: ctx.mcp?.mcpConfigPath,
          settingsPath: ctx.mcp?.settingsPath,
          appendSystemPrompt,
          print,
          allowedTools: options.allowedTools,
        },
        env,
      );
    } catch (err) {
      run.finished = true;
      this.endRun(run);
      this.runs.delete(ticket.id);
      this.deps.closeSession(session.id);
      this.releaseMcp(ctx);
      this.reportStartFailure(job, legacy, `Agent failed to start: ${errMessage(err)}`, session.id);
      return null;
    }

    const command = `${ctx.driverName}${config.resumed ? ` --resume ${prev?.id ?? ""}` : ""}${print ? " -p" : ""} "<${job.kind} prompt>"`;
    this.deps.announceSession(session, { interactive: !print, command, jobId: job.id, ticketId: ticket.id });

    if (config.agentSessionId) {
      const now = this.now();
      const sameAsPrev = !!prev && prev.id === config.agentSessionId;
      const agentSession: TicketAgentSession = {
        id: config.agentSessionId,
        driver: ctx.driverName,
        runnerId: ctx.runnerId,
        resumeCount: config.resumed && prev ? prev.resumeCount + 1 : 0,
        ...(sameAsPrev && prev?.transcriptPath ? { transcriptPath: prev.transcriptPath } : {}),
        ...(config.resumed ? { lastResumedAt: now } : {}),
      };
      this.publishAgentSession(run, agentSession);
    }

    debugLog(
      `jobs: started ${job.kind} job=${job.id} ticket=${ticket.id} session=${session.id} ` +
        `driver=${ctx.driverName} resumed=${config.resumed} agentSession=${config.agentSessionId ?? "?"} cwd=${ctx.workdir}`,
    );
    return session.id;
  }

  private wireSession(run: ActiveRun): void {
    const { session } = run;
    const print = !!run.ctx.options.print;

    if (print) {
      run.disposers.push(
        session.onRawData((data) => {
          if (run.rawSize < RAW_OUTPUT_MAX) {
            run.rawChunks.push(data);
            run.rawSize += data.length;
          }
        }),
      );
      const timeoutMs = this.deps.printTimeoutMs ?? 10 * 60 * 1000;
      const timer = setTimeout(() => {
        if (run.finished) return;
        debugLog(`jobs: print run ${session.id} timed out after ${timeoutMs}ms, closing`);
        // Report the timeout rather than letting the kill pass a truncated
        // stdout off as the finished plan.
        run.finished = true;
        this.endRun(run);
        if (this.runs.get(run.ticketId) === run) this.runs.delete(run.ticketId);
        this.deps.tracker.clearSession(run.ticketId, session.id);
        this.deps.tracker.setActiveJob(run.ticketId, null);
        this.reportStartFailure(run.job, run.legacy, `Agent timed out after ${Math.round(timeoutMs / 60_000)}m`, session.id);
        if (this.deps.getSession(session.id)) this.deps.closeSession(session.id);
        this.releaseMcp(run.ctx);
      }, timeoutMs);
      timer.unref?.();
      run.disposers.push(() => clearTimeout(timer));
    } else {
      const onStatus = (status: AgentStatus) => {
        if (IDLE_STATES.has(status)) {
          if (run.idleSince === null) run.idleSince = this.now();
        } else if (status !== "exited") {
          run.idleSince = null;
          run.stuckReported = false;
        }
      };
      session.on("status", onStatus);
      run.disposers.push(() => session.removeListener("status", onStatus));
      if (IDLE_STATES.has(session.status)) run.idleSince = this.now();

      const interval = this.deps.idleCheckIntervalMs ?? 30_000;
      const timer = setInterval(() => this.checkIdle(run), interval);
      timer.unref?.();
      run.disposers.push(() => clearInterval(timer));
    }

    const onInfo = (info: AgentSessionInfo) => this.onAgentInfo(run, info);
    session.on("agent_session_info", onInfo);
    run.disposers.push(() => session.removeListener("agent_session_info", onInfo));

    this.watchExit(run, (code) => this.onExit(run, code));
  }

  /**
   * Call `handler` once when the agent goes away. A natural PTY exit emits
   * status "exited" then "exit" (with the code); closeSession() (user closed
   * the tab, print timeout) kills the session, which emits only status
   * "exited" before dropping every listener — no "exit" event at all.
   */
  private watchExit(run: ActiveRun, handler: (code: number | undefined) => void): void {
    const { session } = run;
    let fired = false;
    const fire = (code: number | undefined) => {
      if (fired) return;
      fired = true;
      handler(code);
    };
    const onExit = (code?: number) => fire(code);
    // Deferred so a natural exit's "exit" event (which carries the code) wins.
    // Only a session that is really gone counts: a SessionEnd hook (e.g. /clear)
    // also reports "exited" while the agent keeps running.
    const onStatus = (status: AgentStatus) => {
      if (status !== "exited") return;
      setImmediate(() => {
        if (!this.deps.getSession(session.id)) fire(undefined);
      });
    };
    session.on("exit", onExit);
    session.on("status", onStatus);
    run.exitCheck = () => {
      if (!this.deps.getSession(session.id)) fire(undefined);
    };
    run.disposers.push(() => {
      fired = true;
      run.exitCheck = undefined;
      session.removeListener("exit", onExit);
      session.removeListener("status", onStatus);
    });
  }

  /** Stop timers/listeners for a run (does not kill the agent). */
  private endRun(run: ActiveRun): void {
    const disposers = run.disposers;
    run.disposers = [];
    for (const d of disposers) {
      try {
        d();
      } catch {
        // best effort
      }
    }
  }

  /** Close any still-running agent for this ticket before starting a new one. */
  private supersede(ticketId: string): void {
    const run = this.runs.get(ticketId);
    if (!run) return;
    debugLog(`jobs: job ${run.job.id} superseded on ticket ${ticketId}`);
    this.markFinished(run);
    this.endRun(run);
    this.runs.delete(ticketId);
    if (this.deps.getSession(run.session.id)) this.deps.closeSession(run.session.id);
    this.releaseMcp(run.ctx);
  }

  private async prepareWorkspace(
    workdir: string,
    ticketId: string,
    jobId: string,
    briefMarkdown: string,
    mode: "replace" | "append",
  ): Promise<void> {
    try {
      await this.workspace.ensureExcluded(workdir);
    } catch (err) {
      debugLog(`jobs: ensureExcluded failed in ${workdir}: ${errMessage(err)}`);
    }
    try {
      let markdown = briefMarkdown;
      if (mode === "append") {
        const existing = await fsp
          .readFile(path.join(workdir, TICKET_WORKSPACE_DIR, TICKET_WORKSPACE_FILES.brief), "utf-8")
          .catch(() => "");
        if (existing.trim()) markdown = `${existing.trimEnd()}\n\n${briefMarkdown}`;
      }
      await this.workspace.writeBrief(workdir, markdown, { ticketId, jobId });
    } catch (err) {
      debugLog(`jobs: writing brief failed in ${workdir}: ${errMessage(err)}`);
    }
  }

  // -------------------------------------------------------------------------
  // Agent session identity
  // -------------------------------------------------------------------------

  private publishAgentSession(run: ActiveRun, agentSession: TicketAgentSession): void {
    run.agentSession = agentSession;
    this.deps.tracker.setAgentSession(run.ticketId, agentSession, run.ctx.workdir);
    this.deps.send({ type: "cli_agent_session", ticketId: run.ticketId, agentSession: { ...agentSession } });
  }

  /** Sideband reported the agent's real session id / transcript path. */
  private onAgentInfo(run: ActiveRun, info: AgentSessionInfo): void {
    if (!info.agentSessionId && !info.transcriptPath) return;
    const cur = run.agentSession;
    if (!cur) {
      if (!info.agentSessionId) return;
      // Driver could not preset an id (e.g. Gemini): first report defines it.
      const prevLocal = this.deps.tracker.getAgentSession(run.ticketId);
      const resumedSame = run.resumed && prevLocal?.id === info.agentSessionId;
      this.publishAgentSession(run, {
        id: info.agentSessionId,
        driver: run.ctx.driverName,
        runnerId: run.ctx.runnerId,
        resumeCount: resumedSame && prevLocal ? prevLocal.resumeCount + 1 : 0,
        ...(info.transcriptPath ? { transcriptPath: info.transcriptPath } : {}),
        ...(resumedSame ? { lastResumedAt: this.now() } : {}),
      });
      return;
    }
    const idChanged = !!info.agentSessionId && info.agentSessionId !== cur.id;
    const transcriptChanged = !!info.transcriptPath && info.transcriptPath !== cur.transcriptPath;
    if (!idChanged && !transcriptChanged) return;
    if (idChanged) {
      debugLog(`jobs: agent reported session ${info.agentSessionId} (expected ${cur.id})`);
    }
    const next: TicketAgentSession = {
      ...cur,
      id: info.agentSessionId ?? cur.id,
      ...(info.transcriptPath ? { transcriptPath: info.transcriptPath } : {}),
    };
    if (idChanged && !info.transcriptPath) delete next.transcriptPath;
    this.publishAgentSession(run, next);
  }

  // -------------------------------------------------------------------------
  // Idle watchdog (stuck only — never "done")
  // -------------------------------------------------------------------------

  private checkIdle(run: ActiveRun): void {
    run.exitCheck?.();
    if (run.finished || run.stuckReported || run.idleSince === null) return;
    const timeout = this.deps.idleTimeoutMs?.() ?? DEFAULT_IDLE_TIMEOUT_MS;
    const since = Math.max(run.idleSince, run.lastActivityAt);
    const idleFor = this.now() - since;
    if (idleFor < timeout) return;

    run.stuckReported = true;
    const minutes = Math.round(idleFor / 60_000);
    const message = `Agent idle for ${minutes}m without calling complete_phase (waiting for input or stuck)`;
    debugLog(`jobs: ${run.job.id} ${message}`);
    this.deps.tracker.updateStatus(run.ticketId, "stuck");

    if (run.legacy) {
      // Legacy UI has no "stuck" state: keep the phase status and attach the message.
      this.deps.send({
        type: "cli_ticket_status",
        ticketId: run.ticketId,
        sessionId: run.session.id,
        status: run.legacy.mode === "implementation" ? "implementing" : "planning",
        message,
        branchName: run.ctx.branchName ?? undefined,
      });
    } else {
      this.deps.send({ type: "cli_job_failed", jobId: run.job.id, ticketId: run.ticketId, error: message, stuck: true });
    }
  }

  // -------------------------------------------------------------------------
  // Exit
  // -------------------------------------------------------------------------

  private onExit(run: ActiveRun, code: number | undefined): void {
    this.endRun(run);
    if (this.runs.get(run.ticketId) === run) this.runs.delete(run.ticketId);
    this.deps.tracker.clearSession(run.ticketId, run.session.id);
    if (run.finished) {
      this.releaseMcp(run.ctx);
      return;
    }

    const window = this.deps.resumeFailWindowMs ?? 15_000;
    // code undefined = the session was closed (killed), not a failed resume.
    if (run.resumed && code !== undefined && code !== 0 && this.now() - run.spawnedAt < window) {
      debugLog(`jobs: resume of ${run.agentSession?.id ?? "?"} failed fast (code ${code}) — retrying with a fresh session + brief`);
      // Same job: the retry keeps the MCP session (released when it ends).
      run.finished = true;
      void this.spawnRun(run.ctx, true);
      return;
    }

    this.markFinished(run);
    this.releaseMcp(run.ctx);
    this.deps.tracker.setActiveJob(run.ticketId, null);

    if (run.legacy) {
      this.finishLegacyOnExit(run, code);
      return;
    }
    this.deps.tracker.updateStatus(run.ticketId, "failed");
    this.sendJobEnd(run.job, {
      type: "cli_job_failed",
      jobId: run.job.id,
      ticketId: run.ticketId,
      error: `Agent exited (code ${code ?? "unknown"}) before calling complete_phase`,
    });
  }

  private finishLegacyOnExit(run: ActiveRun, code: number | undefined): void {
    const legacy = run.legacy as LegacyRunContext;
    if (legacy.mode === "planning_print") {
      // Fallback: no submit_plan/complete_phase → stdout is the plan (pre-job behaviour).
      const plan = run.submittedPlan?.markdown ?? stripAnsi(run.rawChunks.join("")).trim();
      run.rawChunks = [];
      run.rawSize = 0;
      this.emitLegacyPlanReady(run, plan);
    } else if (legacy.mode === "implementation") {
      this.deps.tracker.updateStatus(run.ticketId, "done");
      this.deps.send({
        type: "cli_implementation_done",
        ticketId: run.ticketId,
        sessionId: run.session.id,
        summary: `(session exited${code !== undefined ? ` with code ${code}` : ""})`,
        gitContext: { branch: run.ctx.branchName ?? undefined },
      });
      this.sendLegacyStatus(run, "done");
    } else {
      // Interactive planning never reported completion on exit before; keep that.
      this.deps.tracker.updateStatus(run.ticketId, "idle");
    }
  }

  private emitLegacyPlanReady(run: ActiveRun, plan: string): void {
    const legacy = run.legacy as LegacyRunContext;
    this.deps.tracker.updateStatus(run.ticketId, "plan_ready");
    this.deps.send({
      type: "cli_plan_ready",
      ticketId: run.ticketId,
      sessionId: run.session.id,
      plan,
      iteration: legacy.iteration,
      feedback: legacy.feedback,
      branchName: run.ctx.branchName ?? undefined,
    });
    this.sendLegacyStatus(run, "plan_ready");
  }

  private sendLegacyStatus(
    run: ActiveRun,
    status: "planning" | "plan_ready" | "implementing" | "done" | "error",
    message?: string,
  ): void {
    this.deps.send({
      type: "cli_ticket_status",
      ticketId: run.ticketId,
      sessionId: run.session.id,
      status,
      ...(message ? { message } : {}),
      branchName: run.ctx.branchName ?? undefined,
    });
  }

  private reportStartFailure(job: Job, legacy: LegacyRunContext | undefined, error: string, sessionId = ""): void {
    debugLog(`jobs: ${job.id} failed to start: ${error}`);
    this.rememberFinished(job, !!legacy);
    this.deps.tracker.updateStatus(job.ticketId, "failed");
    if (legacy) {
      this.deps.send({ type: "cli_ticket_status", ticketId: job.ticketId, sessionId, status: "error", message: error });
    } else {
      this.sendJobEnd(job, { type: "cli_job_failed", jobId: job.id, ticketId: job.ticketId, error });
    }
  }

  // -------------------------------------------------------------------------
  // TicketPhaseBus → relay
  // -------------------------------------------------------------------------

  private attachBus(): void {
    const on = <E extends keyof TicketPhaseBusEvents>(event: E, fn: (p: TicketPhaseBusEvents[E]) => void) => {
      const listener = (p: TicketPhaseBusEvents[E]) => {
        try {
          fn(p);
        } catch (err) {
          debugLog(`jobs: bus ${event} handler failed: ${errMessage(err)}`);
        }
      };
      this.bus.onEvent(event, listener);
      this.busDisposers.push(() => this.bus.offEvent(event, listener));
    };
    // Events of PR jobs (keyed by review id) go to the PR runner, never down the ticket path.
    const pr = this.prJobs;
    on("plan_submitted", (p) => (pr.owns(p.ticketId) ? undefined : this.onPlanSubmitted(p)));
    on("question", (p) => (pr.owns(p.ticketId) ? undefined : this.onQuestion(p)));
    on("decision", (p) => (pr.owns(p.ticketId) ? undefined : this.onDecision(p)));
    on("progress", (p) => (pr.owns(p.ticketId) ? pr.onProgress(p) : this.onProgress(p)));
    on("phase_complete", (p) => (pr.owns(p.ticketId) ? pr.onPhaseComplete(p) : this.onPhaseComplete(p)));
    on("review_submitted", (p) => pr.onReviewSubmitted(p));
  }

  /** The active run an MCP event belongs to (null when stale or unknown). */
  private runFor(ticketId: string, jobId: string | null): ActiveRun | null {
    const run = this.runs.get(ticketId);
    if (!run) return null;
    if (jobId && jobId !== run.job.id && !run.aliases.has(jobId)) return null;
    run.lastActivityAt = this.now();
    run.stuckReported = false;
    return run;
  }

  /** Job id to put on the wire: never leak synthetic legacy ids. */
  private wireJobId(run: ActiveRun | null, jobId: string | null): string | null {
    const id = jobId ?? run?.job.id ?? null;
    if (!id) return null;
    if (run?.legacy && (id === run.job.id || run.aliases.has(id))) return null;
    return isLegacyJobId(id) ? null : id;
  }

  private sendEvent<K extends ForwardedTicketEventKind>(
    ticketId: string,
    run: ActiveRun | null,
    jobId: string | null,
    kind: K,
    payload: TicketEventPayloads[K],
  ): void {
    const agentId = run?.agentSession?.id ?? this.deps.tracker.getAgentSession(ticketId)?.id ?? "agent";
    const driverName = run?.ctx.driverName ?? this.deps.tracker.get(ticketId)?.driverName;
    this.deps.send({
      type: "cli_ticket_event",
      ticketId,
      jobId: this.wireJobId(run, jobId),
      event: {
        kind,
        actor: { type: "agent", id: agentId, ...(driverName ? { displayName: driverName } : {}) },
        payload,
        at: this.now(),
      },
    });
  }

  private onPlanSubmitted(p: TicketPhaseBusEvents["plan_submitted"]): void {
    const run = this.runFor(p.ticketId, p.jobId);
    const plan = {
      steps: p.plan.steps,
      risks: p.plan.risks ?? [],
      files: p.plan.files ?? [],
      markdown: p.plan.markdown,
    };
    if (run) run.submittedPlan = plan;
    const counter = this.deps.tracker.nextPlanIteration(p.ticketId);
    // plan_submitted counts from 1; the legacy iteration (cli_plan_ready) counts from 0.
    const iteration = run?.legacy ? run.legacy.iteration + 1 : counter;
    this.sendEvent(p.ticketId, run, p.jobId, "plan_submitted", { ...plan, iteration });
  }

  private onQuestion(p: TicketPhaseBusEvents["question"]): void {
    const run = this.runFor(p.ticketId, p.jobId);
    this.sendEvent(p.ticketId, run, p.jobId, "question_asked", {
      questionId: p.questionId,
      text: p.question.text,
      blocking: p.question.blocking ?? true,
    });
  }

  private onDecision(p: TicketPhaseBusEvents["decision"]): void {
    const run = this.runFor(p.ticketId, p.jobId);
    this.sendEvent(p.ticketId, run, p.jobId, "decision_recorded", {
      title: p.decision.title,
      rationale: p.decision.rationale,
    });
  }

  private onProgress(p: TicketPhaseBusEvents["progress"]): void {
    const run = this.runFor(p.ticketId, p.jobId);
    this.sendEvent(p.ticketId, run, p.jobId, "progress_reported", {
      step: p.progress.step,
      status: p.progress.status,
      ...(p.progress.note ? { note: p.progress.note } : {}),
    });
  }

  private onPhaseComplete(p: TicketPhaseBusEvents["phase_complete"]): void {
    const run = this.runFor(p.ticketId, p.jobId);
    const { result, summary } = p.completion;
    const testsRun = p.completion.testsRun ?? [];
    const kind = run?.job.kind ?? this.deps.tracker.get(p.ticketId)?.lastJobKind;
    if (!kind) {
      debugLog(`jobs: phase_complete for ticket ${p.ticketId} with no known job — ignored`);
      return;
    }
    // No cli_ticket_event for phase_completed: cli_phase_complete is the
    // channel (the relay rejects phase_completed as a ticket event).

    const tracker = this.deps.tracker;
    const status =
      result === "success" ? (isPlanKind(kind) ? "plan_ready" : "done") : result === "needs_info" ? "needs_info" : "failed";
    // The runner pushes the branch first: the outcome (and the status) follows the push.
    const git = run && !run.finished && !run.legacy && result === "success" && isCodeChangingJob(run.job) ? run.ctx.git : undefined;
    const ticketGit = this.deps.ticketGit;
    // How the session ends, for its summary: the agent stays open after
    // complete_phase and Flaio closes it later. With a push pending, the
    // outcome follows the push (publishAndComplete).
    if (run && !run.finished && !(git && ticketGit)) {
      this.deps.markSessionOutcome?.(run.session.id, result === "success" ? "completed" : result === "failed" ? "failed" : null);
    }
    if (run && git && ticketGit) {
      this.markFinished(run);
      tracker.setActiveJob(p.ticketId, null);
      this.endRunTimersOnly(run);
      void this.publishAndComplete(run, run.job, ticketGit, git, { kind, summary, testsRun });
      return;
    }
    tracker.updateStatus(p.ticketId, status);

    if (!run) {
      const jobId = this.wireJobId(null, p.jobId);
      if (jobId) {
        this.deps.send({ type: "cli_phase_complete", ticketId: p.ticketId, jobId, phase: kind, result, summary, testsRun });
      }
      return;
    }
    if (run.finished) return;
    this.markFinished(run);
    tracker.setActiveJob(p.ticketId, null);
    // The agent stays open (interactive users can keep watching / typing);
    // only the watchdog stops. The next job for the ticket supersedes it.
    this.endRunTimersOnly(run);

    if (run.legacy) {
      this.finishLegacyOnComplete(run, result, summary);
      return;
    }
    const branch = run.ctx.branchName ?? undefined;
    this.sendJobEnd(run.job, {
      type: "cli_phase_complete",
      ticketId: p.ticketId,
      jobId: run.job.id,
      phase: kind,
      result,
      summary,
      testsRun,
      ...(isPlanKind(kind) && run.submittedPlan ? { plan: run.submittedPlan } : {}),
      ...(branch ? { gitContext: { branch } } : {}),
    });
  }

  /**
   * complete_phase(success) of a code-changing job in a ticket worktree: push
   * the ticket branch, then end the job. Success carries the pushed head in
   * gitContext; a push that could not happen ends the job with cli_job_failed
   * (the commits stay on the local branch). The job counts as active until
   * then; a cancel stops the push and nothing is reported.
   */
  private async publishAndComplete(
    run: ActiveRun,
    job: Job,
    ticketGit: TicketGitOps,
    git: TicketBranchState,
    done: { kind: JobKind; summary: string; testsRun: string[] },
  ): Promise<void> {
    const tracker = this.deps.tracker;
    const ticketId = run.ticketId;
    const abort = new AbortController();
    this.publishing.set(job.id, abort);
    // Reported by Flaio, not the agent (same actor as the PR runner's own steps).
    const progress = (status: "started" | "done" | "failed", note?: string) =>
      this.deps.send({
        type: "cli_ticket_event",
        ticketId,
        jobId: job.id,
        event: {
          kind: "progress_reported",
          actor: { type: "agent", id: "flaio", displayName: "flaio" },
          payload: { step: "Push branch", status, ...(note ? { note } : {}) },
          at: this.now(),
        },
      });
    // A run reopened meanwhile (request_changes typed into the live agent) owns the ticket status.
    const setStatus = (status: "done" | "failed") => {
      if (run.job === job) tracker.updateStatus(ticketId, status);
    };
    try {
      progress("started", `${git.remote}/${git.branch}`);
      const pushed = await ticketGit.publish(git, { signal: abort.signal });
      if (abort.signal.aborted) return;
      const note = describeTicketPush(pushed);
      progress("done", note);
      setStatus("done");
      if (run.job === job) this.deps.markSessionOutcome?.(run.session.id, "completed");
      this.sendJobEnd(job, {
        type: "cli_phase_complete",
        ticketId,
        jobId: job.id,
        phase: done.kind,
        result: "success",
        summary: `${done.summary}\n\n${note}`,
        testsRun: done.testsRun,
        // headSha only when that commit is on origin (the platform opens the pull request from it).
        gitContext: { branch: pushed.branch, ...(pushed.headSha ? { headSha: pushed.headSha } : {}) },
      });
    } catch (err) {
      if (abort.signal.aborted) {
        debugLog(`jobs: ${job.id} cancelled while pushing ${git.branch}`);
        return;
      }
      const error = errMessage(err);
      debugLog(`jobs: ${job.id} push of ${git.branch} failed: ${error}`);
      progress("failed", error.slice(0, 500));
      setStatus("failed");
      if (run.job === job) this.deps.markSessionOutcome?.(run.session.id, "failed");
      this.sendJobEnd(job, { type: "cli_job_failed", jobId: job.id, ticketId, error });
    } finally {
      this.publishing.delete(job.id);
    }
  }

  /** After completion keep the exit listener (to clear the PTY mapping) but drop the rest. */
  private endRunTimersOnly(run: ActiveRun): void {
    this.endRun(run);
    this.watchExit(run, () => {
      if (this.runs.get(run.ticketId) === run) this.runs.delete(run.ticketId);
      this.deps.tracker.clearSession(run.ticketId, run.session.id);
      this.releaseMcp(run.ctx);
    });
  }

  private finishLegacyOnComplete(run: ActiveRun, result: "success" | "needs_info" | "failed", summary: string): void {
    const legacy = run.legacy as LegacyRunContext;
    const planning = legacy.mode !== "implementation";
    if (result !== "success") {
      this.sendLegacyStatus(run, "error", `${result === "needs_info" ? "Agent needs more information" : "Agent reported failure"}: ${summary}`);
      return;
    }
    if (planning) {
      this.emitLegacyPlanReady(run, run.submittedPlan?.markdown ?? summary);
      return;
    }
    this.deps.tracker.updateStatus(run.ticketId, "done");
    this.deps.send({
      type: "cli_implementation_done",
      ticketId: run.ticketId,
      sessionId: run.session.id,
      summary,
      gitContext: { branch: run.ctx.branchName ?? undefined },
    });
    this.sendLegacyStatus(run, "done");
  }
}

/** A ticket is handed off before it has a plan, so one started to implement has none. */
const isStartedWithoutPlan = ({ handoffReport }: RunJobOptions): boolean => handoffReport?.outcome === "started" && handoffReport.mode === "implement";

function handoffClaim({ handoffReport }: RunJobOptions): Pick<CliJobClaimedMsg, "handoff"> {
  return handoffReport ? { handoff: handoffReport } : {};
}

function safeDispose(mcp: McpSpawnConfig | undefined): void {
  try {
    mcp?.dispose?.();
  } catch (err) {
    debugLog(`jobs: disposing MCP spawn config failed: ${errMessage(err)}`);
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
