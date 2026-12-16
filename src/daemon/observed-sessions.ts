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
import type { SessionAttention } from "../contracts/live-sessions.js";
import type { RelayToCliMsg } from "../relay/relay-protocol.js";
import { payloadSessionId, payloadString, type HookPayload, type HookToDaemonMsg } from "./protocol.js";
import type { HookConnection } from "./socket-server.js";
import { answerSessionStart, releaseContextWaiters, TeamNotesCache } from "./observed-context.js";
import {
  CLAUDE_HOOKS,
  defaultTimer,
  MAX_OBSERVED_SESSIONS,
  newObservedSession,
  patchSession,
  PIDLESS_IDLE_MS,
  TRANSCRIPT_EVENTS,
  type ObservedEnv,
  type ObservedSession,
  type ObservedSessionsDeps,
  type SessionEndReason,
  type Timer,
} from "./observed-session-model.js";
import { endedSession, registerMessage } from "./observed-messages.js";
import { detectedRepo, repoDetectSessionId, sendGitInfo } from "./observed-relay.js";
import { applyAnswer, cancelWaiter, clearItems, releaseAll, sendAttention, type AnswerMsg } from "./observed-attention.js";
import { openPermissionRequest, sendStatus, settleAttention, updateStatus, waitForReply } from "./observed-hooks.js";
import { flushTranscript, readLastTurns, scheduleTranscript, sendMetadata } from "./observed-transcript.js";
import { ObservedSessionIndex } from "./observed-index.js";
import { leastRecentlyActive, sessionOfProcess } from "./observed-values.js";

export {
  MAX_CACHED_NOTE_DIRS,
  MAX_OBSERVED_SESSIONS,
  PIDLESS_IDLE_MS,
  readSummariesEnabled,
  SESSION_START_NOTES_WAIT_MS,
  TRANSCRIPT_DEBOUNCE_MS,
} from "./observed-session-model.js";
export type {
  EndedObservedSession,
  GitRemoteInfo,
  ObservedSessionsDeps,
  RepoInfo,
  SessionEndReason,
} from "./observed-session-model.js";

export class ObservedSessions {
  private readonly sessions = new ObservedSessionIndex();
  private readonly notes = new TeamNotesCache();
  private readonly timer: Timer;
  private readonly env: ObservedEnv;

  constructor(private readonly deps: ObservedSessionsDeps) {
    this.timer = deps.setTimer ?? defaultTimer;
    this.env = {
      send: (msg) => deps.send(msg),
      now: () => deps.now(),
      log: (line) => deps.log?.(line),
      timer: this.timer,
      readTranscript: (filePath, offset) => deps.readTranscript(filePath, offset),
    };
  }

  /**
   * The observed session of a claude process, for the user-scope MCP server
   * running under it. A claude process can change directory between
   * sessions: the one in `cwd` wins, else its most recently active one.
   * Null without a pid (a directory alone does not name a session).
   */
  findSession(claudePid: number, cwd: string): string | null {
    return sessionOfProcess(this.sessions.all(), claudePid, cwd);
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
    return this.sessions.ids();
  }

  /** Flaio session id of a Claude session_id (tests, diagnostics). */
  flaioIdFor(claudeSessionId: string): string | null {
    return this.sessions.flaioIdFor(claudeSessionId);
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

  private touch(session: ObservedSession, msg: HookToDaemonMsg, claudeSessionId: string): ObservedSession {
    if (session.claudeSessionId !== claudeSessionId) this.switchConversation(session, claudeSessionId, msg.payload);
    const tp = payloadString(msg.payload, "transcript_path");
    if (tp && !session.transcriptPath) patchSession(session, { transcriptPath: tp });
    if (msg.claudePid > 0 && session.claudePid === 0) patchSession(session, { claudePid: msg.claudePid });
    patchSession(session, { lastEventAt: this.deps.now() });
    return session;
  }

  private upsert(msg: HookToDaemonMsg, claudeSessionId: string | null = payloadSessionId(msg.payload)): ObservedSession | null {
    if (!claudeSessionId || this.sessions.hasEnded(claudeSessionId)) return null;
    const cwd = payloadString(msg.payload, "cwd") ?? "";
    const existing = this.sessions.find(claudeSessionId, msg.claudePid, cwd);
    if (existing) return this.touch(existing, msg, claudeSessionId);

    if (this.sessions.size >= MAX_OBSERVED_SESSIONS) {
      const oldest = leastRecentlyActive(this.sessions.all());
      if (oldest) this.endSession(oldest, "evicted");
    }

    const created = newObservedSession({
      sessionId: this.deps.newSessionId?.() ?? `obs-${randomUUID()}`,
      claudeSessionId,
      claudePid: msg.claudePid,
      cwd,
      transcriptPath: payloadString(msg.payload, "transcript_path"),
      entrypoint: msg.entrypoint,
      parentSessionId: msg.flaioParentSessionId || null,
      now: this.deps.now(),
    });
    this.sessions.add(created);
    this.register(created);
    return created;
  }

  /**
   * /clear (or /resume into another conversation): same claude process, new
   * Claude session id. The Flaio session stays; what was pending is superseded
   * and the transcript is read from the new file.
   */
  private switchConversation(session: ObservedSession, claudeSessionId: string, payload: HookPayload): void {
    this.sessions.switchConversation(session, claudeSessionId);
    cancelWaiter(this.env, session, "superseded");
    clearItems(this.env, session, () => true, "superseded");
    patchSession(session, {
      transcriptPath: payloadString(payload, "transcript_path"),
      transcriptOffset: 0,
      transcriptFirstRead: true,
    });
    this.register(session);
  }

  private onSessionEnd(msg: HookToDaemonMsg): void {
    const id = payloadSessionId(msg.payload);
    const session = id ? this.sessions.byConversation(id) : undefined;
    // SessionEnd of a conversation that /clear already replaced: nothing to end.
    if (!session || session.claudeSessionId !== id) return;
    if (payloadString(msg.payload, "reason") === "clear") return;
    this.endSession(session, "session_end");
  }

  private onEvent(hook: string, msg: HookToDaemonMsg): void {
    if (!CLAUDE_HOOKS.has(hook)) return;
    if (hook === "SessionEnd") {
      this.onSessionEnd(msg);
      return;
    }
    const session = this.upsert(msg);
    if (!session) return;

    updateStatus(this.env, session, hook, msg.payload);
    settleAttention(this.env, session, hook, msg.payload);
    if (TRANSCRIPT_EVENTS.has(hook)) scheduleTranscript(this.env, session);
  }

  // ---- SessionStart ------------------------------------------------------------------

  private onSessionStart(msg: HookToDaemonMsg, conn: HookConnection): void {
    const session = this.upsert(msg);
    if (!session) {
      conn.close();
      return;
    }
    updateStatus(this.env, session, "SessionStart", msg.payload);
    answerSessionStart(session, conn, {
      cache: this.notes,
      timer: this.timer,
      relayReady: () => this.deps.relayReady(),
      toolsAvailable: this.deps.toolsAvailable,
    });
  }

  // ---- PermissionRequest -------------------------------------------------------------

  private onPermissionRequest(requestId: string, msg: HookToDaemonMsg, conn: HookConnection): void {
    const session = this.upsert(msg);
    if (!session || !this.deps.relayReady()) {
      // Nobody can answer from the web: leave it to the local dialog right away.
      conn.reply({ v: 1, type: "permission_decision", requestId, behavior: "local" });
      return;
    }
    openPermissionRequest(this.env, session, requestId, msg.payload, conn);
  }

  // ---- Stop: async rewake waiter ---------------------------------------------------------

  private onAwaitReply(sessionId: string, msg: HookToDaemonMsg, conn: HookConnection): void {
    const session = this.upsert(msg, sessionId);
    if (!session) {
      conn.reply({ v: 1, type: "cancel" });
      return;
    }
    waitForReply(this.env, session, msg.payload, conn);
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
      case "relay_repo_detected":
        return this.onRepoDetected(msg);
      case "relay_team_memory":
        return this.onTeamMemory(msg);
      default:
        return false;
    }
  }

  private onRepoDetected(msg: Extract<RelayToCliMsg, { type: "relay_repo_detected" }>): boolean {
    const session = this.sessions.get(msg.sessionId);
    if (!session) return false;
    patchSession(session, { repo: detectedRepo(msg) });
    return true;
  }

  private onTeamMemory(msg: Extract<RelayToCliMsg, { type: "relay_team_memory" }>): boolean {
    const session = this.sessions.get(msg.sessionId);
    if (!session) return false;
    const notes = [...msg.entries];
    patchSession(session, { notes });
    this.notes.remember(session.cwd, notes, msg.repoFullName || null);
    releaseContextWaiters(session);
    return true;
  }

  private onAnswer(msg: AnswerMsg): void {
    const session = this.sessions.get(msg.sessionId);
    if (!session) {
      this.deps.log?.(`answer for unknown session ${msg.sessionId}`);
      return;
    }
    applyAnswer(this.env, session, msg);
    // The relay drops the item from its copy when it routes an answer: always
    // resend the real set, also when the answer could not be applied.
    sendAttention(this.env, session);
  }

  /** Answer the relay's repo detection for our own sessions only. */
  private onGitInfoRequest(requestId: string, viewerId: string): boolean {
    const sessionId = repoDetectSessionId(requestId);
    const session = sessionId === null ? undefined : this.sessions.get(sessionId);
    if (!session || !session.cwd) return false;
    sendGitInfo(this.deps, session.cwd, requestId, viewerId);
    return true;
  }

  /** After (re)connecting: register every session again and resend its state. */
  onRelayReady(): void {
    // The connection may belong to another login now: notes cached for the old one are not reused.
    this.notes.clear();
    this.sessions.all().forEach((session) => {
      this.register(session);
      sendStatus(this.env, session);
      sendMetadata(this.env, session);
      sendAttention(this.env, session);
    });
  }

  private register(session: ObservedSession): void {
    this.deps.send(registerMessage(session, this.deps.runnerId));
  }

  // ---- Transcript ------------------------------------------------------------------------------------

  /** Read new transcript lines and forward them (one read at a time per session). */
  flushTranscript(sessionOrId: ObservedSession | string): Promise<void> {
    const session = typeof sessionOrId === "string" ? this.sessions.get(sessionOrId) : sessionOrId;
    if (!session || !session.transcriptPath) return Promise.resolve();
    return flushTranscript(this.env, session);
  }

  // ---- Liveness and end ---------------------------------------------------------------------------------

  /** Why a session should end now; null while it is alive. */
  private endReason(session: ObservedSession): SessionEndReason | null {
    if (session.claudePid > 0) return this.deps.isAlive(session.claudePid) ? null : "process_gone";
    return this.deps.now() - session.lastEventAt > PIDLESS_IDLE_MS && !session.waiter ? "idle" : null;
  }

  /** End sessions whose claude process is gone (SessionEnd does not fire on kill). */
  sweep(): void {
    this.sessions.all().forEach((session) => {
      const reason = this.endReason(session);
      if (reason) this.endSession(session, reason);
    });
  }

  private endSession(session: ObservedSession, reason: SessionEndReason): void {
    if (!this.sessions.has(session.sessionId)) return;
    this.sessions.remove(session);
    session.transcriptTimer?.cancel();
    patchSession(session, { transcriptTimer: null });
    releaseAll(this.env, session);
    releaseContextWaiters(session);

    const endedAt = this.deps.now();
    const finish = () => {
      sendAttention(this.env, session);
      // SessionEnd is unreliable (not sent on kill): say so explicitly before going away.
      this.deps.send({ type: "cli_session_status", sessionId: session.sessionId, status: "ended" });
      this.deps.send({ type: "cli_unregister_session", sessionId: session.sessionId });
      this.deps.onSessionEnded?.(endedSession(session, endedAt, reason));
    };
    // Forward the last turns before the session goes away.
    void readLastTurns(this.env, session).then(finish);
  }

  /** Daemon shutdown: release every waiting hook and end every session. */
  shutdown(): void {
    this.sessions.all().forEach((session) => this.endSession(session, "shutdown"));
  }
}
