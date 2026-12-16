// ---------------------------------------------------------------------------
// Observed sessions: Claude Code sessions Flaio did not start (plain
// terminal, IDE, desktop app), reported by relay-hook.sh / relay-hook-rpc.mjs
// to the flaio daemon and forwarded to the relay as kind "observed".
//
// One Flaio session per claude process: keyed by CLAUDE_PID + cwd (contracts
// #158), because Claude's session_id changes on /clear while the process
// stays. The current Claude session_id is reported as `observed` on
// cli_register_session. Without a pid (old Claude Code) the Claude session_id
// is the key. SessionEnd does not fire when claude is killed, so a periodic
// kill(pid, 0) sweep ends sessions whose process is gone and reports status
// "ended" (F3 spike, Q5).
//
// Attention (what the session needs from a person):
//   approval / choice  PermissionRequest (choice = AskUserQuestion). The hook
//                      stays connected until the web answers, the local dialog
//                      wins (PostToolUse / PostToolUseFailure / PermissionDenied
//                      for the same call, the next UserPromptSubmit or Stop),
//                      or the hook goes away. Clearing sends "local" and
//                      closes, so the hook process exits at once.
//   prompt question    Stop whose last message asks something, while an
//                      async-rewake waiter (await_reply) is connected. The web
//                      reply goes to the waiter; a UserPromptSubmit (the local
//                      user typed) or a newer Stop cancels it.
// The open-item extraction is shared with managed sessions
// (agents/attention/extract.ts); the answer mapping is hook-decision.ts.
// ---------------------------------------------------------------------------

import { randomUUID } from "node:crypto";
import type { AttentionResolution, AttentionResolutionReason, SessionAttention } from "../contracts/live-sessions.js";
import { LIVE_SESSION_LIMITS, OBSERVED_ENTRYPOINT_MAX, sanitizeAttentionAnswer } from "../contracts/live-sessions.js";
import { isPrivateTeamMemoryItem, type TeamMemoryItem } from "../contracts/supervisor.js";
import { extractFromClaudeHook, ASK_USER_QUESTION_TOOL } from "../agents/attention/extract.js";
import { planHookAnswer, type HookAttentionContext } from "../agents/attention/hook-decision.js";
import { normalizeHookEvent } from "../agents/sideband/sideband-receiver.js";
import { resolveFromClaudeHook, type ResolvedStatus } from "../agents/sideband/status-resolver.js";
import type { CliToRelayMsg, RelayToCliMsg } from "../relay/relay-protocol.js";
import { payloadRecord, payloadSessionId, payloadString, type HookPayload, type HookToDaemonMsg } from "./protocol.js";
import type { HookConnection } from "./socket-server.js";
import { buildSessionContext } from "./session-context.js";
import type { TranscriptChunk, TranscriptMetadata } from "./transcript.js";

/** How long SessionStart waits for the relay's team notes of an unknown repository. */
export const SESSION_START_NOTES_WAIT_MS = 2_000;
/** Transcript reads are coalesced per session over this window. */
export const TRANSCRIPT_DEBOUNCE_MS = 300;
/** Ended session ids remembered so late events do not bring a session back. */
const ENDED_MEMORY = 500;
/** Most sessions observed at once; the least recently active one is dropped beyond it. */
export const MAX_OBSERVED_SESSIONS = 200;
/** Directories whose team notes are cached for the next SessionStart. */
export const MAX_CACHED_NOTE_DIRS = 100;
/** A session without a pid (no liveness check possible) ends after this long without events. */
export const PIDLESS_IDLE_MS = 6 * 60 * 60_000;

const CLAUDE_HOOKS = new Set([
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionDenied",
  "Notification",
  "SubagentStart",
  "SubagentStop",
  "Stop",
  "StopFailure",
  "TaskCompleted",
  "PreCompact",
  "SessionEnd",
]);

/** Events after which the transcript has new lines worth forwarding. */
const TRANSCRIPT_EVENTS = new Set([
  "UserPromptSubmit",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "SubagentStop",
  "PreCompact",
]);

/** evicted: over MAX_OBSERVED_SESSIONS; idle: no pid and no events for PIDLESS_IDLE_MS. */
export type SessionEndReason = "session_end" | "process_gone" | "shutdown" | "evicted" | "idle";

export interface RepoInfo {
  orgId: string;
  repoFullName: string;
  /** K3: the org enabled automatic session summaries (sent with relay_repo_detected). */
  summariesEnabled: boolean;
}

/** What the summary step gets when an observed session ends. */
export interface EndedObservedSession {
  /** Flaio session id (the one registered with the relay). */
  sessionId: string;
  /** Claude session_id of the last conversation (after any /clear). */
  claudeSessionId: string;
  cwd: string;
  transcriptPath: string | null;
  startedAt: number;
  endedAt: number;
  reason: SessionEndReason;
  repo: RepoInfo | null;
  metadata: TranscriptMetadata;
}

export interface GitRemoteInfo {
  branch: string | null;
  remoteUrl: string | null;
}

export interface ObservedSessionsDeps {
  /** Send to the relay; false when it is not connected (the message is dropped). */
  send(msg: CliToRelayMsg): boolean;
  /** The relay connection is authenticated. */
  relayReady(): boolean;
  now(): number;
  isAlive(pid: number): boolean;
  readTranscript(filePath: string, offset: number): Promise<TranscriptChunk>;
  gitInfo(cwd: string): Promise<GitRemoteInfo>;
  onSessionEnded?(session: EndedObservedSession): void;
  /** The user-scope flaio MCP server is registered (memory tools exist in these sessions). */
  toolsAvailable: boolean;
  runnerId?: string;
  /** New Flaio session id (default: "obs-" + a UUID). */
  newSessionId?(): string;
  log?(line: string): void;
  setTimer?(fn: () => void, ms: number): { cancel(): void };
}

interface OpenItem {
  attention: SessionAttention;
  ctx: HookAttentionContext;
  /** The waiting PermissionRequest hook (permission / choice). */
  conn: HookConnection | null;
  toolName?: string;
  toolInputKey?: string;
}

interface ObservedSession {
  /** Flaio session id. */
  sessionId: string;
  /** Map key: pid + cwd, or the Claude session id without a pid. */
  key: string;
  claudeSessionId: string;
  claudePid: number;
  cwd: string;
  transcriptPath: string | null;
  entrypoint: string;
  parentSessionId: string | null;
  startedAt: number;
  lastEventAt: number;
  status: ResolvedStatus | null;
  items: Map<string, OpenItem>;
  waiter: HookConnection | null;
  transcriptOffset: number;
  transcriptFirstRead: boolean;
  transcriptTimer: { cancel(): void } | null;
  transcriptBusy: Promise<void> | null;
  metadata: TranscriptMetadata;
  repo: RepoInfo | null;
  notes: TeamMemoryItem[] | null;
  /** session_start hooks waiting for the notes. */
  contextWaiters: Array<() => void>;
  /** Items that left the set since the last cli_session_attention. */
  resolved: AttentionResolution[];
}

function stableKey(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

function defaultTimer(fn: () => void, ms: number): { cancel(): void } {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return { cancel: () => clearTimeout(t) };
}

function sessionKey(pid: number, cwd: string, claudeSessionId: string): string {
  return pid > 0 ? `pid:${pid}:${cwd}` : `sid:${claudeSessionId}`;
}

export class ObservedSessions {
  /** By Flaio session id. */
  private readonly sessions = new Map<string, ObservedSession>();
  private readonly byKey = new Map<string, string>();
  private readonly byClaudeId = new Map<string, string>();
  /** Claude session ids that ended (or were cleared), so late events do not bring them back. */
  private readonly ended: string[] = [];
  private readonly endedSet = new Set<string>();
  /** Notes last delivered per working directory, so the next session there starts at once. */
  private readonly notesByCwd = new Map<string, { notes: TeamMemoryItem[]; repoFullName: string | null }>();
  private readonly timer: (fn: () => void, ms: number) => { cancel(): void };

  constructor(private readonly deps: ObservedSessionsDeps) {
    this.timer = deps.setTimer ?? defaultTimer;
  }

  /**
   * Remember the notes of a directory for the next session there. Private team
   * notes are never kept: they were delivered for that session's audience, and
   * the next session gets them only from its own delivery.
   */
  private cacheNotes(cwd: string, notes: TeamMemoryItem[], repoFullName: string | null): void {
    this.notesByCwd.delete(cwd);
    this.notesByCwd.set(cwd, { notes: notes.filter((n) => !isPrivateTeamMemoryItem(n)), repoFullName });
    while (this.notesByCwd.size > MAX_CACHED_NOTE_DIRS) {
      const oldest = this.notesByCwd.keys().next().value;
      if (oldest === undefined) break;
      this.notesByCwd.delete(oldest);
    }
  }

  /**
   * The observed session of a claude process, for the user-scope MCP server
   * running under it. A claude process can change directory between
   * sessions: the one in `cwd` wins, else its most recently active one.
   * Null without a pid (a directory alone does not name a session).
   */
  findSession(claudePid: number, cwd: string): string | null {
    if (claudePid <= 0) return null;
    let best: ObservedSession | null = null;
    for (const s of this.sessions.values()) {
      if (s.claudePid !== claudePid) continue;
      if (cwd && s.cwd === cwd) return s.sessionId;
      if (!best || s.lastEventAt > best.lastEventAt) best = s;
    }
    return best?.sessionId ?? null;
  }

  /** Working directory of an observed session; undefined when it is gone. */
  sessionCwd(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.cwd;
  }

  /** "owner/name" the relay detected for an observed session. */
  sessionRepo(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.repo?.repoFullName;
  }

  /** Flaio session ids currently observed (tests, diagnostics). */
  sessionIds(): string[] {
    return [...this.sessions.keys()];
  }

  /** Flaio session id of a Claude session_id (tests, diagnostics). */
  flaioIdFor(claudeSessionId: string): string | null {
    return this.byClaudeId.get(claudeSessionId) ?? null;
  }

  /** Open attention of a session (tests, diagnostics). */
  attentionOf(sessionId: string): SessionAttention[] {
    return [...(this.sessions.get(sessionId)?.items.values() ?? [])].map((i) => i.attention);
  }

  hasWaiter(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.waiter != null;
  }

  // ---- Hooks ----------------------------------------------------------------------

  handleHook(msg: HookToDaemonMsg, conn: HookConnection | null): void {
    switch (msg.type) {
      case "event":
        this.onEvent(msg.hook, msg);
        return;
      case "session_start":
        if (conn) this.onSessionStart(msg, conn);
        return;
      case "permission_request":
        if (conn) this.onPermissionRequest(msg.requestId, msg, conn);
        return;
      case "await_reply":
        if (conn) this.onAwaitReply(msg.sessionId, msg, conn);
        return;
    }
  }

  private rememberEnded(claudeSessionId: string): void {
    if (this.endedSet.has(claudeSessionId)) return;
    this.ended.push(claudeSessionId);
    this.endedSet.add(claudeSessionId);
    while (this.ended.length > ENDED_MEMORY) {
      const old = this.ended.shift();
      if (old) this.endedSet.delete(old);
    }
  }

  private bySessionClaudeId(claudeSessionId: string): ObservedSession | undefined {
    const id = this.byClaudeId.get(claudeSessionId);
    return id ? this.sessions.get(id) : undefined;
  }

  private upsert(msg: HookToDaemonMsg, claudeSessionId: string | null = payloadSessionId(msg.payload)): ObservedSession | null {
    if (!claudeSessionId || this.endedSet.has(claudeSessionId)) return null;
    const payload = msg.payload;
    const cwd = payloadString(payload, "cwd") ?? "";
    let session = this.bySessionClaudeId(claudeSessionId);
    if (!session && msg.claudePid > 0) {
      const id = this.byKey.get(sessionKey(msg.claudePid, cwd, claudeSessionId));
      session = id ? this.sessions.get(id) : undefined;
    }
    if (session) {
      if (session.claudeSessionId !== claudeSessionId) this.switchConversation(session, claudeSessionId, payload);
      const tp = payloadString(payload, "transcript_path");
      if (tp && !session.transcriptPath) session.transcriptPath = tp;
      if (msg.claudePid > 0 && session.claudePid === 0) session.claudePid = msg.claudePid;
      session.lastEventAt = this.deps.now();
      return session;
    }

    if (this.sessions.size >= MAX_OBSERVED_SESSIONS) {
      let oldest: ObservedSession | null = null;
      for (const s of this.sessions.values()) if (!oldest || s.lastEventAt < oldest.lastEventAt) oldest = s;
      if (oldest) this.endSession(oldest, "evicted");
    }

    const created: ObservedSession = {
      sessionId: this.deps.newSessionId?.() ?? `obs-${randomUUID()}`,
      key: sessionKey(msg.claudePid, cwd, claudeSessionId),
      claudeSessionId,
      claudePid: msg.claudePid,
      cwd,
      transcriptPath: payloadString(payload, "transcript_path"),
      entrypoint: msg.entrypoint,
      parentSessionId: msg.flaioParentSessionId || null,
      startedAt: this.deps.now(),
      lastEventAt: this.deps.now(),
      status: null,
      items: new Map(),
      waiter: null,
      transcriptOffset: 0,
      transcriptFirstRead: true,
      transcriptTimer: null,
      transcriptBusy: null,
      metadata: {},
      repo: null,
      notes: null,
      contextWaiters: [],
      resolved: [],
    };
    this.sessions.set(created.sessionId, created);
    this.byKey.set(created.key, created.sessionId);
    this.byClaudeId.set(claudeSessionId, created.sessionId);
    this.register(created);
    return created;
  }

  /**
   * /clear (or /resume into another conversation): same claude process, new
   * Claude session id. The Flaio session stays; what was pending is superseded
   * and the transcript is read from the new file.
   */
  private switchConversation(session: ObservedSession, claudeSessionId: string, payload: HookPayload): void {
    this.byClaudeId.delete(session.claudeSessionId);
    this.rememberEnded(session.claudeSessionId);
    session.claudeSessionId = claudeSessionId;
    this.byClaudeId.set(claudeSessionId, session.sessionId);
    this.cancelWaiter(session, "superseded");
    this.clearItems(session, () => true, "superseded");
    session.transcriptPath = payloadString(payload, "transcript_path");
    session.transcriptOffset = 0;
    session.transcriptFirstRead = true;
    this.register(session);
  }

  private onEvent(hook: string, msg: HookToDaemonMsg): void {
    if (!CLAUDE_HOOKS.has(hook)) return;
    if (hook === "SessionEnd") {
      const id = payloadSessionId(msg.payload);
      const session = id ? this.bySessionClaudeId(id) : undefined;
      // SessionEnd of a conversation that /clear already replaced: nothing to end.
      if (session && session.claudeSessionId === id) {
        const reason = payloadString(msg.payload, "reason");
        if (reason === "clear") return;
        this.endSession(session, "session_end");
      }
      return;
    }
    const session = this.upsert(msg);
    if (!session) return;

    this.updateStatus(session, hook, msg.payload);

    switch (hook) {
      case "UserPromptSubmit":
        // The local user typed (or a relayed reply woke the session): nothing is pending any more.
        this.clearItems(session, () => true, "answered_local");
        this.cancelWaiter(session, "answered_local");
        break;
      case "PostToolUse":
      case "PostToolUseFailure":
      case "PermissionDenied":
        this.clearMatchingPermission(session, msg.payload);
        break;
      case "Stop":
      case "StopFailure":
        // The turn is over: no tool call can still be waiting for permission.
        this.clearItems(session, (i) => i.ctx.channel !== "prompt", "answered_local");
        break;
      default:
        break;
    }
    if (TRANSCRIPT_EVENTS.has(hook)) this.scheduleTranscript(session);
  }

  private updateStatus(session: ObservedSession, hook: string, payload: HookPayload): void {
    const resolved = resolveFromClaudeHook(normalizeHookEvent({ ...payload, hook }));
    const prev = session.status;
    session.status = resolved;
    if (
      prev &&
      prev.agentStatus === resolved.agentStatus &&
      stableKey(prev.detailed) === stableKey(resolved.detailed) &&
      prev.toolName === resolved.toolName
    ) {
      return;
    }
    this.sendStatus(session);
  }

  private sendStatus(session: ObservedSession): void {
    const s = session.status;
    if (!s) return;
    this.deps.send({
      type: "cli_session_status",
      sessionId: session.sessionId,
      status: s.agentStatus,
      detailedState: s.detailed.state,
      detailedDetail: "detail" in s.detailed ? s.detailed.detail : undefined,
      currentTool: s.toolName,
    });
  }

  // ---- SessionStart ------------------------------------------------------------------

  private onSessionStart(msg: HookToDaemonMsg, conn: HookConnection): void {
    const session = this.upsert(msg);
    if (!session) {
      conn.close();
      return;
    }
    this.updateStatus(session, "SessionStart", msg.payload);
    const reply = () => {
      if (conn.closed) return;
      const cached = this.notesByCwd.get(session.cwd);
      const notes = session.notes ?? cached?.notes ?? null;
      const repoFullName = session.repo?.repoFullName ?? cached?.repoFullName ?? null;
      conn.reply({
        v: 1,
        type: "context",
        additionalContext: buildSessionContext({ notes, repoFullName, toolsAvailable: this.deps.toolsAvailable }),
      });
    };
    if (session.notes || this.notesByCwd.has(session.cwd) || !this.deps.relayReady()) {
      reply();
      return;
    }
    // First session in this directory: give the relay a moment to deliver the team notes.
    const timer = this.timer(() => {
      // Remember that nothing came, so the next session here does not wait again.
      if (!this.notesByCwd.has(session.cwd)) this.cacheNotes(session.cwd, [], null);
      reply();
    }, SESSION_START_NOTES_WAIT_MS);
    session.contextWaiters.push(() => {
      timer.cancel();
      reply();
    });
    conn.onClose(() => timer.cancel());
  }

  // ---- PermissionRequest -------------------------------------------------------------

  private onPermissionRequest(requestId: string, msg: HookToDaemonMsg, conn: HookConnection): void {
    const session = this.upsert(msg);
    if (!session || !this.deps.relayReady()) {
      // Nobody can answer from the web: leave it to the local dialog right away.
      conn.reply({ v: 1, type: "permission_decision", requestId, behavior: "local" });
      return;
    }
    const toolName = payloadString(msg.payload, "tool_name") ?? undefined;
    const toolInput = payloadRecord(msg.payload, "tool_input") ?? {};
    this.updateStatus(session, "PermissionRequest", msg.payload);
    const signal = extractFromClaudeHook(normalizeHookEvent({ ...msg.payload, hook: "PermissionRequest" }), {
      now: this.deps.now(),
      newId: () => requestId,
    });
    if (signal.op !== "open" && signal.op !== "open_if_none") {
      conn.reply({ v: 1, type: "permission_decision", requestId, behavior: "local" });
      return;
    }
    const ctx: HookAttentionContext = { channel: signal.item.channel, toolInput };
    if (toolName === ASK_USER_QUESTION_TOOL) {
      const questions = toolInput.questions;
      const first = Array.isArray(questions) ? (questions[0] as unknown) : null;
      const question =
        first && typeof first === "object" && typeof (first as Record<string, unknown>).question === "string"
          ? ((first as Record<string, unknown>).question as string)
          : undefined;
      ctx.channel = "choice";
      ctx.questionText = question;
      ctx.options = signal.item.attention.options;
    }
    this.addItem(session, {
      attention: signal.item.attention,
      ctx,
      conn,
      toolName,
      toolInputKey: stableKey(toolInput),
    });
    conn.onClose(() => {
      // The hook timed out or Claude moved on: the item is no longer answerable.
      const item = session.items.get(requestId);
      if (item && item.conn === conn) {
        session.items.delete(requestId);
        this.resolve(session, requestId, "answered_local");
        this.sendAttention(session);
      }
    });
  }

  private clearMatchingPermission(session: ObservedSession, payload: HookPayload): void {
    const toolName = payloadString(payload, "tool_name");
    const key = stableKey(payloadRecord(payload, "tool_input") ?? {});
    const permissionItems = [...session.items.values()].filter((i) => i.ctx.channel !== "prompt");
    const exact = permissionItems.filter((i) => i.toolName === toolName && i.toolInputKey === key);
    const matches = exact.length > 0 ? exact : permissionItems.filter((i) => i.toolName === toolName);
    const ids = new Set(matches.map((i) => i.attention.requestId));
    this.clearItems(session, (i) => ids.has(i.attention.requestId), "answered_local");
  }

  // ---- Stop: async rewake waiter ---------------------------------------------------------

  private onAwaitReply(sessionId: string, msg: HookToDaemonMsg, conn: HookConnection): void {
    const session = this.upsert(msg, sessionId);
    if (!session) {
      conn.reply({ v: 1, type: "cancel" });
      return;
    }
    // One waiter per session: a newer Stop replaces the older one and its question.
    this.cancelWaiter(session, "superseded");
    session.waiter = conn;
    conn.onClose(() => {
      if (session.waiter !== conn) return;
      session.waiter = null;
      this.clearItems(session, (i) => i.ctx.channel === "prompt", "answered_local");
    });
    const signal = extractFromClaudeHook(normalizeHookEvent({ ...msg.payload, hook: "Stop" }), {
      now: this.deps.now(),
      newId: () => randomUUID(),
    });
    if (signal.op === "open") {
      this.addItem(session, { attention: signal.item.attention, ctx: { channel: "prompt" }, conn: null });
    }
    this.scheduleTranscript(session);
  }

  private cancelWaiter(session: ObservedSession, reason: AttentionResolutionReason): void {
    const waiter = session.waiter;
    session.waiter = null;
    this.clearItems(session, (i) => i.ctx.channel === "prompt", reason);
    waiter?.reply({ v: 1, type: "cancel" });
  }

  // ---- Attention set -------------------------------------------------------------------------

  private addItem(session: ObservedSession, item: OpenItem): void {
    // Keep the set within the relay's cap: drop the oldest first.
    while (session.items.size >= LIVE_SESSION_LIMITS.attentionPerSession) {
      const oldest = session.items.keys().next().value;
      if (oldest === undefined) break;
      const dropped = session.items.get(oldest);
      session.items.delete(oldest);
      this.resolve(session, oldest, "superseded");
      dropped?.conn?.reply({ v: 1, type: "permission_decision", requestId: oldest, behavior: "local" });
    }
    session.items.set(item.attention.requestId, item);
    this.sendAttention(session);
  }

  private resolve(session: ObservedSession, requestId: string, reason: AttentionResolutionReason): void {
    session.resolved = session.resolved.filter((r) => r.requestId !== requestId);
    session.resolved.push({ requestId, reason, at: this.deps.now() });
    // Bounded like the relay's sanitiser.
    if (session.resolved.length > LIVE_SESSION_LIMITS.attentionPerSession * 2) {
      session.resolved = session.resolved.slice(-LIVE_SESSION_LIMITS.attentionPerSession * 2);
    }
  }

  /** Remove items; waiting permission hooks are told to leave it to the local dialog. */
  private clearItems(
    session: ObservedSession,
    which: (item: OpenItem) => boolean,
    reason: AttentionResolutionReason,
  ): void {
    let changed = false;
    for (const [id, item] of [...session.items]) {
      if (!which(item)) continue;
      session.items.delete(id);
      this.resolve(session, id, reason);
      changed = true;
      item.conn?.reply({ v: 1, type: "permission_decision", requestId: id, behavior: "local" });
    }
    if (changed) this.sendAttention(session);
  }

  private sendAttention(session: ObservedSession): void {
    const resolved = session.resolved;
    session.resolved = [];
    this.deps.send({
      type: "cli_session_attention",
      sessionId: session.sessionId,
      attention: [...session.items.values()].map((i) => i.attention),
      ...(resolved.length > 0 ? { resolved } : {}),
    });
  }

  // ---- Relay ------------------------------------------------------------------------------------

  /** Messages from the relay for observed sessions. Returns true when handled. */
  handleRelayMessage(msg: RelayToCliMsg): boolean {
    switch (msg.type) {
      case "relay_answer_attention":
        this.onAnswer(msg);
        return true;
      case "relay_request_git_info":
        return this.onGitInfoRequest(msg.requestId, msg.viewerId);
      case "relay_repo_detected": {
        const session = this.sessions.get(msg.sessionId);
        if (!session) return false;
        session.repo = {
          orgId: msg.orgId,
          repoFullName: msg.repoFullName,
          summariesEnabled: readSummariesEnabled(msg),
        };
        return true;
      }
      case "relay_team_memory": {
        const session = this.sessions.get(msg.sessionId);
        if (!session) return false;
        session.notes = [...msg.entries];
        this.cacheNotes(session.cwd, session.notes, msg.repoFullName || null);
        for (const w of session.contextWaiters.splice(0)) w();
        return true;
      }
      default:
        return false;
    }
  }

  private onAnswer(msg: Extract<RelayToCliMsg, { type: "relay_answer_attention" }>): void {
    const session = this.sessions.get(msg.sessionId);
    if (!session) {
      this.deps.log?.(`answer for unknown session ${msg.sessionId}`);
      return;
    }
    this.applyAnswer(session, msg);
    // The relay drops the item from its copy when it routes an answer: always
    // resend the real set, also when the answer could not be applied.
    this.sendAttention(session);
  }

  private applyAnswer(session: ObservedSession, msg: Extract<RelayToCliMsg, { type: "relay_answer_attention" }>): void {
    const item = session.items.get(msg.requestId);
    if (!item) {
      this.deps.log?.(`answer for unknown attention ${msg.sessionId}/${msg.requestId}`);
      return;
    }
    const answer = sanitizeAttentionAnswer(msg.answer, item.ctx.channel === "choice" ? item.ctx.options : undefined);
    if (!answer) {
      this.deps.log?.(`answer rejected for ${msg.requestId}: does not match the prompt`);
      return;
    }
    const plan = planHookAnswer(item.ctx, answer, msg.answeredBy.name);
    if (plan.kind === "invalid") {
      this.deps.log?.(`answer rejected for ${msg.requestId}: ${plan.reason}`);
      return;
    }
    if (plan.kind === "permission") {
      session.items.delete(msg.requestId);
      if (!item.conn || item.conn.closed) {
        // The local dialog won the race.
        this.resolve(session, msg.requestId, "answered_local");
        return;
      }
      this.resolve(session, msg.requestId, "answered_remote");
      item.conn.reply({ v: 1, type: "permission_decision", requestId: msg.requestId, ...plan.decision });
      return;
    }
    const waiter = session.waiter;
    session.items.delete(msg.requestId);
    if (!waiter || waiter.closed) {
      this.deps.log?.(`reply for ${msg.sessionId} dropped: the session is not waiting`);
      this.resolve(session, msg.requestId, "answered_local");
      return;
    }
    session.waiter = null;
    this.resolve(session, msg.requestId, "answered_remote");
    waiter.reply({ v: 1, type: "reply", text: plan.text });
  }

  /** Answer the relay's repo detection for our own sessions only (never browse for a browser). */
  private onGitInfoRequest(requestId: string, viewerId: string): boolean {
    const prefix = "repo-detect-";
    if (!requestId.startsWith(prefix)) return false;
    const session = this.sessions.get(requestId.slice(prefix.length));
    if (!session || !session.cwd) return false;
    void this.deps
      .gitInfo(session.cwd)
      .then((info) => {
        this.deps.send({
          type: "cli_git_info_result",
          requestId,
          viewerId,
          branch: info.branch,
          remoteUrl: info.remoteUrl,
          commits: [],
          changedFiles: 0,
          isClean: true,
          error: null,
        });
      })
      .catch((err: unknown) => this.deps.log?.(`git info failed: ${err instanceof Error ? err.message : String(err)}`));
    return true;
  }

  /** After (re)connecting: register every session again and resend its state. */
  onRelayReady(): void {
    // The connection may belong to another login now: notes cached for the old one are not reused.
    this.notesByCwd.clear();
    for (const session of this.sessions.values()) {
      this.register(session);
      this.sendStatus(session);
      this.sendMetadata(session);
      this.sendAttention(session);
    }
  }

  private register(session: ObservedSession): void {
    this.deps.send({
      type: "cli_register_session",
      sessionId: session.sessionId,
      driverName: "claude",
      displayName: "Claude Code",
      cwd: session.cwd,
      status: session.status?.agentStatus ?? "starting",
      cols: 80,
      rows: 24,
      interactive: session.entrypoint !== "sdk-cli" && session.entrypoint !== "sdk-ts" && session.entrypoint !== "sdk-py",
      kind: "observed",
      driver: "claude",
      agentLabel: "Claude Code · observed",
      observed: {
        claudeSessionId: session.claudeSessionId,
        ...(session.claudePid > 0 ? { claudePid: session.claudePid } : {}),
        ...(session.entrypoint ? { entrypoint: session.entrypoint.slice(0, OBSERVED_ENTRYPOINT_MAX) } : {}),
      },
      ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
      ...(this.deps.runnerId ? { runnerId: this.deps.runnerId } : {}),
    });
  }

  // ---- Transcript ------------------------------------------------------------------------------------

  private scheduleTranscript(session: ObservedSession): void {
    if (!session.transcriptPath || session.transcriptTimer) return;
    session.transcriptTimer = this.timer(() => {
      session.transcriptTimer = null;
      void this.flushTranscript(session);
    }, TRANSCRIPT_DEBOUNCE_MS);
  }

  /** Read new transcript lines and forward them (one read at a time per session). */
  async flushTranscript(sessionOrId: ObservedSession | string): Promise<void> {
    const session = typeof sessionOrId === "string" ? this.sessions.get(sessionOrId) : sessionOrId;
    if (!session || !session.transcriptPath) return;
    while (session.transcriptBusy) await session.transcriptBusy;
    const run = this.readAndSend(session);
    session.transcriptBusy = run;
    try {
      await run;
    } finally {
      session.transcriptBusy = null;
    }
  }

  private async readAndSend(session: ObservedSession): Promise<void> {
    const path = session.transcriptPath;
    if (!path) return;
    let chunk: TranscriptChunk;
    try {
      chunk = await this.deps.readTranscript(path, session.transcriptOffset);
    } catch (err) {
      this.deps.log?.(`transcript read failed: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    session.transcriptOffset = chunk.offset;
    const batch = LIVE_SESSION_LIMITS.transcriptEventsPerMessage;
    // A session seen mid-way (the daemon started later): only its recent turns.
    const events = session.transcriptFirstRead ? chunk.events.slice(-batch) : chunk.events;
    session.transcriptFirstRead = false;
    for (let i = 0; i < events.length; i += batch) {
      this.deps.send({ type: "cli_observed_transcript", sessionId: session.sessionId, events: events.slice(i, i + batch) });
    }
    const before = stableKey(session.metadata);
    session.metadata = { ...session.metadata, ...chunk.metadata };
    if (stableKey(session.metadata) !== before) this.sendMetadata(session);
  }

  private sendMetadata(session: ObservedSession): void {
    const m = session.metadata;
    if (Object.keys(m).length === 0) return;
    this.deps.send({
      type: "cli_session_metadata",
      sessionId: session.sessionId,
      modelId: m.model,
      totalCostUsd: m.costUsd,
      totalDurationMs: m.durationMs,
      totalLinesAdded: m.linesAdded,
      totalLinesRemoved: m.linesRemoved,
    });
  }

  // ---- Liveness and end ---------------------------------------------------------------------------------

  /** End sessions whose claude process is gone (SessionEnd does not fire on kill). */
  sweep(): void {
    for (const session of [...this.sessions.values()]) {
      if (session.claudePid > 0) {
        if (!this.deps.isAlive(session.claudePid)) this.endSession(session, "process_gone");
      } else if (this.deps.now() - session.lastEventAt > PIDLESS_IDLE_MS && !session.waiter) {
        this.endSession(session, "idle");
      }
    }
  }

  private endSession(session: ObservedSession, reason: SessionEndReason): void {
    if (!this.sessions.has(session.sessionId)) return;
    this.sessions.delete(session.sessionId);
    if (this.byKey.get(session.key) === session.sessionId) this.byKey.delete(session.key);
    if (this.byClaudeId.get(session.claudeSessionId) === session.sessionId) this.byClaudeId.delete(session.claudeSessionId);
    this.rememberEnded(session.claudeSessionId);
    session.transcriptTimer?.cancel();
    session.transcriptTimer = null;
    const open = [...session.items];
    // Empty the set before releasing hooks: their close listeners must find nothing to resolve.
    session.items.clear();
    for (const [id, item] of open) {
      this.resolve(session, id, "session_ended");
      item.conn?.reply({ v: 1, type: "permission_decision", requestId: id, behavior: "local" });
    }
    const waiter = session.waiter;
    session.waiter = null;
    waiter?.reply({ v: 1, type: "cancel" });
    for (const w of session.contextWaiters.splice(0)) w();

    const endedAt = this.deps.now();
    const finish = () => {
      this.sendAttention(session);
      // SessionEnd is unreliable (not sent on kill): say so explicitly before going away.
      this.deps.send({ type: "cli_session_status", sessionId: session.sessionId, status: "ended" });
      this.deps.send({ type: "cli_unregister_session", sessionId: session.sessionId });
      this.deps.onSessionEnded?.({
        sessionId: session.sessionId,
        claudeSessionId: session.claudeSessionId,
        cwd: session.cwd,
        transcriptPath: session.transcriptPath,
        startedAt: session.startedAt,
        endedAt,
        reason,
        repo: session.repo,
        metadata: session.metadata,
      });
    };
    // Forward the last turns before the session goes away.
    void this.readAndSendSafe(session).then(finish);
  }

  private async readAndSendSafe(session: ObservedSession): Promise<void> {
    try {
      while (session.transcriptBusy) await session.transcriptBusy;
      await this.readAndSend(session);
    } catch {
      // Best effort: the session ends either way.
    }
  }

  /** Daemon shutdown: release every waiting hook and end every session. */
  shutdown(): void {
    for (const session of [...this.sessions.values()]) this.endSession(session, "shutdown");
  }
}

/**
 * K3 adds `sessionSummariesEnabled` to relay_repo_detected (absent = off).
 * Read it without depending on the schema version: top level or in settings.
 */
export function readSummariesEnabled(msg: object): boolean {
  const record = msg as Record<string, unknown>;
  if (record.sessionSummariesEnabled === true) return true;
  const settings = record.settings;
  return typeof settings === "object" && settings !== null && (settings as Record<string, unknown>).sessionSummariesEnabled === true;
}
