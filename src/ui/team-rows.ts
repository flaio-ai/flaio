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

type ParentOf = (row: LiveRow) => string | null;

/** Orchestrators first, each followed by the sessions it started; then the rest, in list order. */
function treeOrder(rows: readonly LiveRow[], parentOf: ParentOf): LiveRow[] {
  const orchestrators = rows.filter((r) => r.role === "orchestrator");
  const orchestratorIds = new Set(orchestrators.map((r) => r.sessionId));
  const childrenOf = (orchestrator: LiveRow): LiveRow[] =>
    rows
      .filter((child) => child.role !== "orchestrator" && parentOf(child) === orchestrator.sessionId)
      .map((child) => ({ ...child, role: "child" }));
  const trees = orchestrators.flatMap((orchestrator) => [orchestrator, ...childrenOf(orchestrator)]);
  const rest = rows.filter((row) => {
    const parent = parentOf(row);
    return row.role !== "orchestrator" && !(parent !== null && orchestratorIds.has(parent));
  });
  return [...trees, ...rest];
}

/** Fills in the plan step title of each ↳ row from its orchestrator's plan. */
function withStepTitles(rows: readonly LiveRow[], parentOf: ParentOf): LiveRow[] {
  return rows.map((row) => {
    if (row.role !== "child" || row.stepTitle) return row;
    const parent = rows.find((r) => r.role === "orchestrator" && r.sessionId === parentOf(row));
    const step = stepForSession(parent?.plan, row.sessionId);
    return step ? { ...row, stepTitle: step.title } : row;
  });
}

const orderedRows = (rows: readonly LiveRow[], parentOf: ParentOf): LiveRow[] => withStepTitles(treeOrder(rows, parentOf), parentOf);

function localRow(
  session: SessionState,
  localAttention: BuildLiveGroupsInput["localAttention"],
  localPlan: BuildLiveGroupsInput["localPlan"],
): LiveRow {
  const plan = session.isOrchestrator && localPlan?.sessionId === session.id ? localPlan.plan : null;
  const step =
    session.parentSessionId && localPlan?.sessionId === session.parentSessionId ? stepForSession(localPlan.plan, session.id) : null;
  return {
    sessionId: session.id,
    label: localSessionLabel(session),
    activity: describeSessionActivity(session),
    tone: toneFor(session.status),
    role: session.isOrchestrator ? "orchestrator" : "plain",
    needs: localAttention[session.id]?.length ?? 0,
    local: true,
    plan,
    stepTitle: step?.title ?? null,
    observed: false,
    remote: null,
  };
}

function remoteRow(session: TeamSession): LiveRow {
  return {
    sessionId: session.sessionId,
    label: sessionLabelFor(session),
    activity: remoteActivity(session),
    tone: toneFor(session.status),
    role: session.kind === "orchestrator" ? "orchestrator" : "plain",
    needs: session.attention.length,
    local: false,
    plan: session.plan,
    stepTitle: null,
    observed: session.kind === "observed",
    remote: session,
  };
}

interface OwnerSessions {
  key: string;
  name: string;
  sessions: TeamSession[];
}

const ownerKey = (session: TeamSession): string => session.ownerUid ?? `unknown:${session.ownerName ?? ""}`;

/** Teammates' sessions grouped by owner (named after the owner's first session), sorted by name. */
function groupByOwner(sessions: readonly TeamSession[]): OwnerSessions[] {
  const keys = [...new Set(sessions.map(ownerKey))];
  const owners = keys.map((key) => {
    const owned = sessions.filter((s) => ownerKey(s) === key);
    return { key, name: ownerLabel(owned[0]), sessions: owned };
  });
  return [...owners].sort((a, b) => a.name.localeCompare(b.name));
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
  const localParents = new Map(local.map((s) => [s.id, s.parentSessionId ?? null]));
  const parentOf: ParentOf = (row) => (row.local ? (localParents.get(row.sessionId) ?? null) : (row.remote?.parentSessionId ?? null));
  const isMine = (s: TeamSession) => myUid !== null && s.ownerUid === myUid;

  // This process's own sessions echoed back are already listed from the local copy.
  const myRemoteRows = team.filter((s) => isMine(s) && !localIds.has(s.sessionId)).map(remoteRow);
  const myRows = [...local.map((s) => localRow(s, localAttention, localPlan)), ...myRemoteRows];
  const others = groupByOwner(team.filter((s) => !isMine(s)));

  return [
    { key: "you", name: "You", you: true, rows: orderedRows(myRows, parentOf) },
    ...others.map((owner) => ({ key: owner.key, name: owner.name, you: false, rows: orderedRows(owner.sessions.map(remoteRow), parentOf) })),
  ];
}
