// ---------------------------------------------------------------------------
// Index of the observed sessions: by Flaio session id, by claude process
// (pid + cwd) and by the current Claude session_id, plus the Claude session
// ids that ended so late events do not bring them back.
// ---------------------------------------------------------------------------

import { ENDED_MEMORY, patchSession, sessionKey, type ObservedSession } from "./observed-session-model.js";
import { mapWith, mapWithout, setWithNewest } from "./observed-values.js";

export class ObservedSessionIndex {
  /** By Flaio session id. */
  private sessions: ReadonlyMap<string, ObservedSession> = new Map();
  private byKey: ReadonlyMap<string, string> = new Map();
  private byClaudeId: ReadonlyMap<string, string> = new Map();
  /** Claude session ids that ended (or were cleared). */
  private ended: ReadonlySet<string> = new Set();

  get size(): number {
    return this.sessions.size;
  }

  get(sessionId: string): ObservedSession | undefined {
    return this.sessions.get(sessionId);
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** The sessions now (a copy: ending one while iterating is safe). */
  all(): ObservedSession[] {
    return [...this.sessions.values()];
  }

  ids(): string[] {
    return [...this.sessions.keys()];
  }

  flaioIdFor(claudeSessionId: string): string | null {
    return this.byClaudeId.get(claudeSessionId) ?? null;
  }

  hasEnded(claudeSessionId: string): boolean {
    return this.ended.has(claudeSessionId);
  }

  byConversation(claudeSessionId: string): ObservedSession | undefined {
    const id = this.byClaudeId.get(claudeSessionId);
    return id ? this.sessions.get(id) : undefined;
  }

  /** The session of this conversation, else of this claude process in this directory. */
  find(claudeSessionId: string, claudePid: number, cwd: string): ObservedSession | undefined {
    const byConversation = this.byConversation(claudeSessionId);
    if (byConversation || claudePid <= 0) return byConversation;
    const id = this.byKey.get(sessionKey(claudePid, cwd, claudeSessionId));
    return id ? this.sessions.get(id) : undefined;
  }

  add(session: ObservedSession): void {
    this.sessions = mapWith(this.sessions, session.sessionId, session);
    this.byKey = mapWith(this.byKey, session.key, session.sessionId);
    this.byClaudeId = mapWith(this.byClaudeId, session.claudeSessionId, session.sessionId);
  }

  /** The session is known to the relay by a new Flaio id; its process and conversation mapping stay. */
  rekey(session: ObservedSession, sessionId: string): void {
    this.sessions = mapWith(mapWithout(this.sessions, session.sessionId), sessionId, session);
    if (this.byKey.get(session.key) === session.sessionId) this.byKey = mapWith(this.byKey, session.key, sessionId);
    if (this.byClaudeId.get(session.claudeSessionId) === session.sessionId) {
      this.byClaudeId = mapWith(this.byClaudeId, session.claudeSessionId, sessionId);
    }
    patchSession(session, { sessionId });
  }

  /** The session now runs another conversation; the old one counts as ended. */
  switchConversation(session: ObservedSession, claudeSessionId: string): void {
    this.byClaudeId = mapWithout(this.byClaudeId, session.claudeSessionId);
    this.rememberEnded(session.claudeSessionId);
    patchSession(session, { claudeSessionId });
    this.byClaudeId = mapWith(this.byClaudeId, claudeSessionId, session.sessionId);
  }

  remove(session: ObservedSession): void {
    this.sessions = mapWithout(this.sessions, session.sessionId);
    if (this.byKey.get(session.key) === session.sessionId) this.byKey = mapWithout(this.byKey, session.key);
    if (this.byClaudeId.get(session.claudeSessionId) === session.sessionId) {
      this.byClaudeId = mapWithout(this.byClaudeId, session.claudeSessionId);
    }
    this.rememberEnded(session.claudeSessionId);
  }

  private rememberEnded(claudeSessionId: string): void {
    this.ended = setWithNewest(this.ended, claudeSessionId, ENDED_MEMORY);
  }
}
