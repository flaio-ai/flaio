// ---------------------------------------------------------------------------
// A teammate's live session as the TUI keeps it: the fields of
// RelaySessionInfo the Team view shows, read from an untrusted relay message.
// Everything is bounded; anything that does not parse is dropped.
// ---------------------------------------------------------------------------

import {
  LIVE_SESSION_LIMITS,
  sanitizeAttentionResolutions,
  sanitizeOrchestratorPlan,
  sanitizeOwnerName,
  sanitizeSessionAttentionList,
  type AttentionResolution,
  type OrchestratorPlan,
  type SessionAttention,
} from "../../contracts/live-sessions.js";
import { isSessionKind, type SessionKind } from "../../contracts/session-lineage.js";
import { sanitizeDisplayText } from "../../terminal/safe-text.js";
import { displayAttention, displayPlan, displayText } from "./team-display-text.js";

/** Most sessions one workspace snapshot may hold in the TUI; extra ones are dropped. */
export const TEAM_SESSION_LIMIT = 200;

const TEXT_MAX = 200;
const PATH_MAX = 1024;

export interface TeamSession {
  sessionId: string;
  ownerUid: string | null;
  ownerName: string | null;
  driverName: string;
  displayName: string;
  /** Agent label ("Claude Code · orchestrator"), when the CLI sent one. */
  agentLabel: string | null;
  cwd: string;
  repoFullName: string | null;
  status: string;
  detailedState: string | null;
  currentTool: string | null;
  kind: SessionKind | null;
  parentSessionId: string | null;
  cols: number;
  rows: number;
  attention: SessionAttention[];
  plan: OrchestratorPlan | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Display text from a teammate: no escape sequences or control characters, trimmed and capped. */
function text(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = sanitizeDisplayText(value).trim();
  if (trimmed === "") return null;
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max);
}

function id(value: unknown): string | null {
  if (typeof value !== "string" || value === "" || value.length > LIVE_SESSION_LIMITS.id) return null;
  return value;
}

function dimension(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 500 ? value : fallback;
}

/** One session from relay_workspace_sessions / relay_workspace_session_update, or null. */
export function sanitizeTeamSession(input: unknown): TeamSession | null {
  if (!isRecord(input)) return null;
  const sessionId = id(input.sessionId);
  if (!sessionId) return null;
  const kind = isSessionKind(input.kind) ? input.kind : null;
  return {
    sessionId,
    ownerUid: id(input.ownerUid),
    ownerName: displayText(sanitizeOwnerName(input.ownerName)),
    driverName: text(input.driverName, 64) ?? "agent",
    displayName: text(input.displayName, TEXT_MAX) ?? "Session",
    agentLabel: text(input.agentLabel, 80),
    cwd: text(input.cwd, PATH_MAX) ?? "",
    repoFullName: text(input.repoFullName, TEXT_MAX),
    status: text(input.status, 32) ?? "unknown",
    detailedState: text(input.detailedState, 32),
    currentTool: text(input.currentTool, LIVE_SESSION_LIMITS.toolName),
    kind,
    parentSessionId: id(input.parentSessionId),
    cols: dimension(input.cols, 120),
    rows: dimension(input.rows, 40),
    attention: sanitizeSessionAttentionList(input.attention).map(displayAttention),
    plan: kind === "orchestrator" ? displayPlan(sanitizeOrchestratorPlan(input.plan)) : null,
  };
}

/** The sessions of a snapshot, capped at TEAM_SESSION_LIMIT, one per id. */
export function sanitizeTeamSessions(input: unknown): TeamSession[] {
  if (!Array.isArray(input)) return [];
  return input.reduce<TeamSession[]>((kept, raw: unknown) => {
    // Full: the rest is not even parsed.
    if (kept.length >= TEAM_SESSION_LIMIT) return kept;
    const session = sanitizeTeamSession(raw);
    if (!session || kept.some((k) => k.sessionId === session.sessionId)) return kept;
    return [...kept, session];
  }, []);
}

export { sanitizeAttentionResolutions, type AttentionResolution };
