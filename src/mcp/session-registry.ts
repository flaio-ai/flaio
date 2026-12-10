// ---------------------------------------------------------------------------
// MCP session registry (CLI side)
//
// Each spawned agent that gets the Flaio MCP server gets a random per-session
// token. The MCP server process (spawned by the agent CLI) presents it on
// every forwarded tool call; the hook server only accepts calls whose token is
// registered here, and the token alone decides which ticket/job/worktree (or,
// for a session without a ticket, which Flaio session) the call applies to.
// ---------------------------------------------------------------------------

import { randomBytes } from "node:crypto";
import type { SessionBoundToolset, TicketBoundToolset } from "../contracts/mcp-tools.js";

/** A ticket or pull request job: the binding names the ticket (the review id for PR jobs). */
export interface TicketMcpSessionBinding {
  ticketId: string;
  jobId: string | null;
  /** Flaio session hosting the agent, when known. */
  sessionId?: string | null;
  /** Ticket worktree. When unknown, the MCP server's reported cwd is used. */
  worktreePath: string | null;
  /** Tools the session may call. Absent = the ticket tools. */
  toolset?: TicketBoundToolset;
  /** pr_review: submit_review is accepted once ("pending" while it is being handled). */
  reviewSubmission?: "pending" | "done";
  createdAt: number;
}

/** The orchestrator session or a plain interactive session: no ticket, bound to a Flaio session. */
export interface SessionMcpSessionBinding {
  ticketId: null;
  jobId: null;
  /** Flaio session id of the agent session the token was issued to. */
  sessionId: string;
  /** Working directory of the session. When unknown, the MCP server's reported cwd is used. */
  worktreePath: string | null;
  toolset: SessionBoundToolset;
  createdAt: number;
}

/** Discriminated on `ticketId` (null = no ticket); see isTicketMcpSession. */
export type McpSessionBinding = TicketMcpSessionBinding | SessionMcpSessionBinding;

export type NewMcpSessionBinding =
  | Omit<TicketMcpSessionBinding, "createdAt">
  | Omit<SessionMcpSessionBinding, "createdAt">;

export function isTicketMcpSession(binding: McpSessionBinding): binding is TicketMcpSessionBinding {
  return binding.ticketId !== null;
}

const sessions = new Map<string, McpSessionBinding>();

export function registerMcpSession(binding: NewMcpSessionBinding): string {
  const token = randomBytes(32).toString("hex");
  sessions.set(token, { ...binding, createdAt: Date.now() });
  return token;
}

export function resolveMcpSession(token: unknown): McpSessionBinding | null {
  if (typeof token !== "string" || token.length !== 64) return null;
  return sessions.get(token) ?? null;
}

/**
 * Update a binding in place (e.g. when the worktree path or the next job id
 * becomes known). The identity of a binding does not change: a patch cannot
 * turn a ticket binding into a session binding or the other way round.
 */
export function updateMcpSession(
  token: string,
  patch: Partial<Pick<TicketMcpSessionBinding, "jobId" | "worktreePath" | "sessionId">>,
): boolean {
  const cur = sessions.get(token);
  if (!cur) return false;
  if (isTicketMcpSession(cur)) {
    sessions.set(token, { ...cur, ...patch });
    return true;
  }
  // A session binding keeps its session and has no job: only the path can change.
  if (patch.worktreePath !== undefined) sessions.set(token, { ...cur, worktreePath: patch.worktreePath });
  return true;
}

/**
 * pr_review: claim the session's single submit_review. Returns false when a
 * review was already submitted (or is being handled) for this token.
 */
export function claimReviewSubmission(token: string): boolean {
  const cur = sessions.get(token);
  if (!cur || !isTicketMcpSession(cur) || cur.reviewSubmission) return false;
  cur.reviewSubmission = "pending";
  return true;
}

/** Settle a claim: "done" keeps it, "released" lets the agent submit again (invalid input). */
export function settleReviewSubmission(token: string, outcome: "done" | "released"): void {
  const cur = sessions.get(token);
  if (!cur || !isTicketMcpSession(cur)) return;
  cur.reviewSubmission = outcome === "done" ? "done" : undefined;
}

export function revokeMcpSession(token: string): void {
  sessions.delete(token);
}

/** Revoke every token bound to a ticket (call when the ticket's agent exits). */
export function revokeMcpSessionsForTicket(ticketId: string): void {
  for (const [token, b] of sessions) {
    if (b.ticketId === ticketId) sessions.delete(token);
  }
}

/** Revoke every token bound to a Flaio session (call when the session ends). */
export function revokeMcpSessionsForSession(sessionId: string): void {
  for (const [token, b] of sessions) {
    if (b.sessionId === sessionId) sessions.delete(token);
  }
}

/** Test helper. */
export function _clearMcpSessions(): void {
  sessions.clear();
}
