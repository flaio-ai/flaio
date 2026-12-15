// ---------------------------------------------------------------------------
// The lineage a session reports on cli_register_session: is it the
// orchestrator, a worker started by the orchestrator or a job, or the user's
// own session; which orchestrator/job/ticket/runner it belongs to. Pure:
// relay-client passes in the runner id, ticket and driver display name.
// ---------------------------------------------------------------------------

import type { SessionState } from "../store/app-store.js";
import {
  SESSION_AGENT_LABEL_MAX,
  SESSION_LINEAGE_ID_MAX,
  defaultAgentLabel,
  type SessionKind,
  type SessionLineage,
} from "../contracts/session-lineage.js";

export type LineageSession = Pick<
  SessionState,
  "id" | "driverName" | "displayName" | "isOrchestrator" | "startedBy" | "parentSessionId" | "jobId" | "ticketId"
>;

export interface LineageContext {
  /** This CLI's runner id. */
  runnerId: string | null;
  /** Ticket the tracker links to the session, when the session does not carry one itself. */
  trackedTicketId?: string;
  /** "Claude Code" for "claude"; falls back to the session's display name. */
  driverDisplayName?: string;
}

export function sessionKindOf(session: LineageSession): SessionKind {
  if (session.isOrchestrator) return "orchestrator";
  if (session.parentSessionId || session.jobId) return "worker";
  if (session.startedBy === "orchestrator" || session.startedBy === "job") return "worker";
  return "interactive";
}

function id(value: string | null | undefined): string | undefined {
  return value && value.length <= SESSION_LINEAGE_ID_MAX ? value : undefined;
}

export function sessionLineage(session: LineageSession, ctx: LineageContext): SessionLineage {
  const kind = sessionKindOf(session);
  const lineage: SessionLineage = {
    kind,
    driver: session.driverName,
    agentLabel: defaultAgentLabel(ctx.driverDisplayName ?? session.displayName, kind).slice(0, SESSION_AGENT_LABEL_MAX),
  };
  const parent = id(session.parentSessionId);
  if (parent && parent !== session.id && kind !== "orchestrator") lineage.parentSessionId = parent;
  const jobId = id(session.jobId);
  if (jobId) lineage.jobId = jobId;
  const ticketId = id(session.ticketId ?? ctx.trackedTicketId);
  if (ticketId) lineage.ticketId = ticketId;
  const runnerId = id(ctx.runnerId);
  if (runnerId) lineage.runnerId = runnerId;
  return lineage;
}

/** Stable key of the lineage fields: re-register a session when it changes. */
export function lineageKey(lineage: SessionLineage): string {
  return [lineage.kind, lineage.parentSessionId, lineage.jobId, lineage.ticketId, lineage.driver, lineage.agentLabel, lineage.runnerId]
    .map((v) => v ?? "")
    .join("|");
}
