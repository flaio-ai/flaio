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

import type { SessionAttention } from "../contracts/live-sessions.js";
import type { RelayToCliMsg } from "../relay/relay-protocol.js";
import { payloadSessionId, payloadString, type HookPayload, type HookToDaemonMsg } from "./protocol.js";
import type { HookConnection } from "./socket-server.js";
import { answerSessionStart, TeamNotesCache } from "./observed-context.js";
import { endObservedSession, endReason, type ObservedEndContext } from "./observed-end.js";
import { CLAUDE_HOOKS, defaultTimer, MAX_OBSERVED_SESSIONS, newObservedSession, newObservedSessionId, patchSession, TRANSCRIPT_EVENTS } from "./observed-session-model.js";
import type { ObservedEnv, ObservedSession, ObservedSessionsDeps, SessionEndReason, Timer } from "./observed-session-model.js";
import { registerMessage } from "./observed-messages.js";
import { handleObservedRelayMessage } from "./observed-relay.js";
import { cancelWaiter, clearItems, sendAttention } from "./observed-attention.js";
import { openPermissionRequest, sendStatus, settleAttention, updateStatus, waitForReply } from "./observed-hooks.js";
import { flushTranscript, scheduleTranscript, sendMetadata } from "./observed-transcript.js";
import { ObservedSessionIndex } from "./observed-index.js";
import { leastRecentlyActive, sessionOfProcess } from "./observed-values.js";
import { MAX_SESSION_REKEYS } from "../relay/relay-session-ids.js";

export { MAX_CACHED_NOTE_DIRS, MAX_OBSERVED_SESSIONS, PIDLESS_IDLE_MS, readSummariesEnabled } from "./observed-session-model.js";
export { SESSION_START_NOTES_WAIT_MS, TRANSCRIPT_DEBOUNCE_MS } from "./observed-session-model.js";
export type { EndedObservedSession, GitRemoteInfo, ObservedSessionsDeps, RepoInfo, SessionEndReason } from "./observed-session-model.js";

export class ObservedSessions {
  private readonly sessions = new ObservedSessionIndex();
  private readonly notes = new TeamNotesCache();
  private readonly timer: Timer;
  private readonly env: ObservedEnv;
  private readonly endContext: ObservedEndContext;

  constructor(private readonly deps: ObservedSessionsDeps) {
    this.timer = deps.setTimer ?? defaultTimer;
    this.env = {
      send: (msg) => deps.send(msg),
      now: () => deps.now(),
      log: (line) => deps.log?.(line),
      timer: this.timer,
      readTranscript: (filePath, offset) => deps.readTranscript(filePath, offset),
      answerPolicy: () => deps.answerPolicy(),
    };
    this.endContext = { sessions: this.sessions, env: this.env, deps };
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
      sessionId: this.deps.newSessionId?.() ?? newObservedSessionId(),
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
    if (msg.type === "relay_session_register_refused") return this.onRegisterRefused(msg.sessionId);
    return handleObservedRelayMessage({ sessions: this.sessions, notes: this.notes, env: this.env, deps: this.deps }, msg);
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

  /**
   * Another user holds this session's id on the relay (it refuses, never
   * evicts). The session gets a fresh random id, keeps its claude process and
   * conversation mapping, and is registered again with its state. After
   * MAX_SESSION_REKEYS refusals it stays local.
   */
  private onRegisterRefused(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    if (session.idRefusals >= MAX_SESSION_REKEYS) {
      this.deps.log?.(`session ${sessionId}: id refused again by the relay, it stays local`);
      return true;
    }
    const fresh = this.deps.newSessionId?.() ?? newObservedSessionId();
    this.sessions.rekey(session, fresh);
    patchSession(session, { idRefusals: session.idRefusals + 1 });
    this.deps.log?.(`session ${sessionId}: id in use by another user on the relay, registered again as ${fresh}`);
    this.register(session);
    sendStatus(this.env, session);
    sendMetadata(this.env, session);
    sendAttention(this.env, session);
    return true;
  }

  private register(session: ObservedSession): void {
    this.deps.send(registerMessage(session, this.deps.runnerId?.(), this.deps.teamSharing()));
  }

  // ---- Transcript ------------------------------------------------------------------------------------

  /** Read new transcript lines and forward them (one read at a time per session). */
  flushTranscript(sessionOrId: ObservedSession | string): Promise<void> {
    const session = typeof sessionOrId === "string" ? this.sessions.get(sessionOrId) : sessionOrId;
    if (!session || !session.transcriptPath) return Promise.resolve();
    return flushTranscript(this.env, session);
  }

  // ---- Liveness and end ---------------------------------------------------------------------------------

  /** End sessions whose claude process is gone (SessionEnd does not fire on kill). */
  sweep(): void {
    this.sessions.all().forEach((session) => {
      const reason = endReason(this.endContext, session);
      if (reason) this.endSession(session, reason);
    });
  }

  private endSession(session: ObservedSession, reason: SessionEndReason): void {
    endObservedSession(this.endContext, session, reason);
  }

  /** Daemon shutdown: release every waiting hook and end every session. */
  shutdown(): void {
    this.sessions.all().forEach((session) => this.endSession(session, "shutdown"));
  }
}
