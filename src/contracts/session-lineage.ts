// MIRROR of flaio-app packages/shared/src/session-lineage.ts — keep the two in sync.
// Session lineage: what a live session is (orchestrator, worker, interactive)
// and where it came from (parent session, job, ticket). Sent on
// cli_register_session; every field is optional, so older relays ignore them
// and older CLIs simply omit them.

export const SESSION_KINDS = ["orchestrator", "worker", "interactive", "observed"] as const;

/**
 * orchestrator: the pinned supervisor session (it starts and steers others).
 * worker: started by an orchestrator or a job, not by the user.
 * interactive: started by the user (the default when absent).
 * observed: a Claude Code session Flaio did not start (plain terminal, IDE,
 *   desktop app), reported by the local flaio daemon through hooks. Its
 *   terminal is not available; viewers get a read-only conversation view.
 */
export type SessionKind = (typeof SESSION_KINDS)[number];

export interface SessionLineage {
  kind?: SessionKind;
  /** Flaio session id of the orchestrator session that started this one (same CLI). */
  parentSessionId?: string;
  /** Job the session runs (job-spawned sessions). */
  jobId?: string;
  /** Ticket the session works on, when known. */
  ticketId?: string;
  /** Driver id of the agent ("claude", "codex", ...). */
  driver?: string;
  /** Human label of the agent, e.g. "Claude Code · orchestrator". */
  agentLabel?: string;
  /** Runner (CLI install) the session runs on. */
  runnerId?: string;
}

/** Longest id the relay keeps. */
export const SESSION_LINEAGE_ID_MAX = 128;
/** Longest agent label the relay keeps. */
export const SESSION_AGENT_LABEL_MAX = 80;

export function isSessionKind(value: unknown): value is SessionKind {
  return typeof value === "string" && (SESSION_KINDS as readonly string[]).includes(value);
}

/** Kind of a session whose kind may be missing: a parent or a job makes it a worker. */
export function effectiveSessionKind(lineage: SessionLineage): SessionKind {
  if (lineage.kind) return lineage.kind;
  if (lineage.parentSessionId || lineage.jobId) return "worker";
  return "interactive";
}

const KIND_SUFFIX: Record<SessionKind, string | null> = {
  orchestrator: "orchestrator",
  worker: "worker",
  interactive: null,
  observed: "observed",
};

/** "Claude Code · orchestrator"; just "Claude Code" for an interactive session. */
export function defaultAgentLabel(driverDisplayName: string, kind: SessionKind): string {
  const suffix = KIND_SUFFIX[kind];
  return suffix ? `${driverDisplayName} · ${suffix}` : driverDisplayName;
}
