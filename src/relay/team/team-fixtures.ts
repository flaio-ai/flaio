// Test fixtures for the Team view (not shipped behaviour; imported by tests and captures).
import type { SessionAttention } from "../../contracts/live-sessions.js";
import type { TeamSession } from "./team-session.js";

export function teamSession(sessionId: string, patch: Partial<TeamSession> = {}): TeamSession {
  return {
    sessionId,
    ownerUid: "u-ana",
    ownerName: "Ana Ruiz",
    driverName: "claude",
    displayName: "Claude Code",
    agentLabel: null,
    cwd: "/home/ana/web-app",
    repoFullName: null,
    status: "running",
    detailedState: null,
    currentTool: null,
    kind: "interactive",
    parentSessionId: null,
    cols: 80,
    rows: 24,
    attention: [],
    plan: null,
    ...patch,
  };
}

export function attention(requestId: string, patch: Partial<SessionAttention> = {}): SessionAttention {
  return { kind: "question", text: "Which database?", requestId, createdAt: 1_000, ...patch };
}
/** Test helper: the value, or a failed test when it is missing (instead of a non-null assertion). */
export function must<T>(value: T | null | undefined, what = "value"): T {
  if (value === null || value === undefined) throw new Error(`expected a ${what}`);
  return value;
}
