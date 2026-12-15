// Order of the session rows in the sidebar and the top tabs: the orchestrator
// first, the sessions it started right under it (marked as its children),
// then every other session in store order. Every row keeps its store index,
// which is its Alt+N number.

import type { SessionState } from "../store/app-store.js";

export type SessionRowRole = "orchestrator" | "child" | "orphan" | "job" | "plain";

export interface SessionRow {
  session: SessionState;
  /** Position in the store (Alt+N jumps to index + 1). */
  index: number;
  role: SessionRowRole;
}

/**
 * The orchestrator's own glyph, used for its sidebar row, its tab and its
 * header icon. Not ◆: that one is the workspace marker and the Gemini icon.
 */
export const ORCHESTRATOR_GLYPH = "◎";

/** Name prefix that marks a row's role (one column plus a space, ASCII-safe widths). */
export const ROLE_MARKERS: Record<SessionRowRole, string> = {
  orchestrator: `${ORCHESTRATOR_GLYPH} `,
  child: "↳ ",
  orphan: "↳ ",
  job: "» ",
  plain: "",
};

export function rowRole(session: SessionState, orchestratorIds: ReadonlySet<string>): SessionRowRole {
  if (session.isOrchestrator) return "orchestrator";
  if (session.parentSessionId) return orchestratorIds.has(session.parentSessionId) ? "child" : "orphan";
  if (session.startedBy === "orchestrator") return "orphan";
  if (session.jobId || session.startedBy === "job") return "job";
  return "plain";
}

export function orderSessionRows(sessions: readonly SessionState[]): SessionRow[] {
  const orchestratorIds = new Set(sessions.filter((s) => s.isOrchestrator).map((s) => s.id));
  const rows = sessions.map((session, index) => ({ session, index, role: rowRole(session, orchestratorIds) }));
  const out: SessionRow[] = [];
  for (const row of rows) {
    if (row.role !== "orchestrator") continue;
    out.push(row);
    for (const child of rows) if (child.role === "child" && child.session.parentSessionId === row.session.id) out.push(child);
  }
  for (const row of rows) if (row.role !== "orchestrator" && row.role !== "child") out.push(row);
  return out;
}

/**
 * Header note for the active session: what it is and who started it.
 * null for a plain session the user started.
 */
export function sessionOriginLabel(session: SessionState, sessions: readonly SessionState[]): string | null {
  if (session.isOrchestrator) {
    const started = sessions.filter((s) => s.parentSessionId === session.id).length;
    return `${started} session${started === 1 ? "" : "s"} started`;
  }
  if (session.parentSessionId || session.startedBy === "orchestrator") {
    const index = sessions.findIndex((s) => s.isOrchestrator && s.id === session.parentSessionId);
    return index >= 0 ? `↳ started by the orchestrator (${index + 1})` : "↳ started by an orchestrator that has ended";
  }
  if (session.jobId || session.startedBy === "job") {
    return session.ticketId ? `» job for ticket ${session.ticketId}` : "» job";
  }
  return null;
}
