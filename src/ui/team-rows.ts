// "Live now" in the Team view: every live session of the workspace grouped by
// person (you first), each person's orchestrator first with the sessions it
// started under it (◎ / ↳, as in the sidebar), and plan progress on the ◎ row.

import type { OrchestratorPlan } from "../contracts/live-sessions.js";
import type { SessionState } from "../store/app-store.js";
import type { TeamSession } from "../relay/team/team-session.js";
import { localSessionLabel, ownerLabel, sessionLabelFor } from "../relay/team/needs-you.js";
import { describeSessionActivity } from "./components/session-overview-row.js";
import { ORCHESTRATOR_GLYPH } from "./session-rows.js";
import { stepForSession } from "./plan-view.js";

export type LiveRowRole = "orchestrator" | "child" | "plain";

export interface LiveRow {
  sessionId: string;
  label: string;
  activity: string;
  /** Status tone for the dot. */
  tone: "running" | "waiting" | "permission" | "ended" | "idle";
  role: LiveRowRole;
  /** Open attention items. */
  needs: number;
  /** A session of this process (Enter switches to it); otherwise watched read-only. */
  local: boolean;
  plan: OrchestratorPlan | null;
  /** Title of the plan step a ↳ row runs. */
  stepTitle: string | null;
  observed: boolean;
  /** The stream entry, for a remote session (needed to watch it). */
  remote: TeamSession | null;
}

export interface PersonGroup {
  key: string;
  name: string;
  you: boolean;
  rows: LiveRow[];
}

export const ROW_MARKERS: Record<LiveRowRole, string> = {
  orchestrator: `${ORCHESTRATOR_GLYPH} `,
  child: "↳ ",
  plain: "",
};

function toneFor(status: string): LiveRow["tone"] {
  switch (status) {
    case "running":
    case "starting":
      return "running";
    case "waiting_input":
      return "waiting";
    case "waiting_permission":
      return "permission";
    case "exited":
    case "ended":
      return "ended";
    default:
      return "idle";
  }
}

const REMOTE_STATUS: Record<string, string> = {
  running: "working",
  starting: "starting",
  waiting_input: "waiting",
  waiting_permission: "permission",
  exited: "ended",
  ended: "ended",
  idle: "idle",
};

function remoteActivity(session: TeamSession): string {
  if (session.status === "running" && session.currentTool) return session.currentTool;
  if (session.status === "waiting_permission" && session.currentTool) return `permission: ${session.currentTool}`;
  const base = REMOTE_STATUS[session.status] ?? session.status;
  return session.kind === "observed" ? `observed · ${base}` : base;
}

/** Orchestrators first, each followed by the sessions it started; then the rest, in list order. */
function treeOrder(rows: LiveRow[], parentOf: (row: LiveRow) => string | null): LiveRow[] {
  const ids = new Set(rows.filter((r) => r.role === "orchestrator").map((r) => r.sessionId));
  const out: LiveRow[] = [];
  for (const row of rows) {
    if (row.role !== "orchestrator") continue;
    out.push(row);
    for (const child of rows) {
      const parent = parentOf(child);
      if (child.role !== "orchestrator" && parent !== null && parent === row.sessionId) out.push({ ...child, role: "child" });
    }
  }
  for (const row of rows) {
    const parent = parentOf(row);
    if (row.role === "orchestrator" || (parent !== null && ids.has(parent))) continue;
    out.push(row);
  }
  return out;
}

export interface BuildLiveGroupsInput {
  local: readonly SessionState[];
  localAttention: Readonly<Record<string, readonly unknown[]>>;
  localPlan: { sessionId: string; plan: OrchestratorPlan } | null;
  team: readonly TeamSession[];
  myUid: string | null;
}

export function buildLiveGroups({ local, localAttention, localPlan, team, myUid }: BuildLiveGroupsInput): PersonGroup[] {
  const localIds = new Set(local.map((s) => s.id));
  const parents = new Map<string, string | null>();

  const myRows: LiveRow[] = local.map((s) => {
    parents.set(`l:${s.id}`, s.parentSessionId ?? null);
    const plan = s.isOrchestrator && localPlan?.sessionId === s.id ? localPlan.plan : null;
    const step = s.parentSessionId && localPlan?.sessionId === s.parentSessionId ? stepForSession(localPlan.plan, s.id) : null;
    return {
      sessionId: s.id,
      label: localSessionLabel(s),
      activity: describeSessionActivity(s),
      tone: toneFor(s.status),
      role: s.isOrchestrator ? "orchestrator" : "plain",
      needs: localAttention[s.id]?.length ?? 0,
      local: true,
      plan,
      stepTitle: step?.title ?? null,
      observed: false,
      remote: null,
    };
  });

  const remoteRow = (s: TeamSession): LiveRow => {
    parents.set(`r:${s.sessionId}`, s.parentSessionId);
    return {
      sessionId: s.sessionId,
      label: sessionLabelFor(s),
      activity: remoteActivity(s),
      tone: toneFor(s.status),
      role: s.kind === "orchestrator" ? "orchestrator" : "plain",
      needs: s.attention.length,
      local: false,
      plan: s.plan,
      stepTitle: null,
      observed: s.kind === "observed",
      remote: s,
    };
  };

  const others = new Map<string, { name: string; sessions: TeamSession[] }>();
  for (const s of team) {
    const isMine = myUid !== null && s.ownerUid === myUid;
    if (isMine) {
      // This process's own sessions echoed back are already listed from the local copy.
      if (!localIds.has(s.sessionId)) myRows.push(remoteRow(s));
      continue;
    }
    const key = s.ownerUid ?? `unknown:${s.ownerName ?? ""}`;
    const group = others.get(key) ?? { name: ownerLabel(s), sessions: [] };
    group.sessions.push(s);
    others.set(key, group);
  }

  const parentOf = (prefix: "l" | "r") => (row: LiveRow) => parents.get(`${row.local ? "l" : prefix}:${row.sessionId}`) ?? null;
  const withSteps = (rows: LiveRow[]) =>
    rows.map((row) => {
      if (row.role !== "child" || row.stepTitle) return row;
      const parent = rows.find((r) => r.role === "orchestrator" && r.sessionId === parentOf("r")(row));
      const step = stepForSession(parent?.plan, row.sessionId);
      return step ? { ...row, stepTitle: step.title } : row;
    });

  const groups: PersonGroup[] = [];
  groups.push({ key: "you", name: "You", you: true, rows: withSteps(treeOrder(myRows, parentOf("r"))) });
  const sorted = [...others.entries()].sort((a, b) => a[1].name.localeCompare(b[1].name));
  for (const [key, group] of sorted) {
    groups.push({ key, name: group.name, you: false, rows: withSteps(treeOrder(group.sessions.map(remoteRow), parentOf("r"))) });
  }
  return groups;
}
