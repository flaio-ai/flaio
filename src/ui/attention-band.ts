import path from "node:path";
import chalk from "chalk";
import type { AgentActivity, SessionAgentActivity } from "../contracts/agent-activity.js";
import type { SessionState } from "../store/app-store.js";
import { composeLine, seg, type Segment } from "./line.js";
import { UNKNOWN } from "./subagent-rows.js";

type BandSession = Pick<SessionState, "id" | "cwd" | "status" | "detailedStatus" | "currentTool" | "isOrchestrator">;

const NEEDS_YOU_STYLE = chalk.bold.hex("#FFA500");
const WORKING_STYLE = chalk.bold.green;
const SEPARATOR = " · ";

const sessionLabel = (session: BandSession, index: number): string =>
  `${index + 1} ${session.isOrchestrator ? "Orchestrator" : path.basename(session.cwd) || session.cwd}`;

const isAskingQuestion = (session: BandSession): boolean =>
  session.status === "waiting_input" &&
  session.detailedStatus?.state === "waiting_input" &&
  session.detailedStatus.detail === "ask_question";

const agentsOf = (activity: Readonly<Record<string, SessionAgentActivity>>, sessionId: string): AgentActivity[] =>
  Object.values(activity[sessionId] ?? {});

const sessionNeeds = (session: BandSession, label: string): string[] => {
  if (session.status === "waiting_permission") return [`${label} permission${session.currentTool ? `: ${session.currentTool}` : ""}`];
  return isAskingQuestion(session) ? [`${label} question`] : [];
};

const blockedAgentNeeds = (agents: readonly AgentActivity[], label: string): string[] =>
  agents.filter((agent) => agent.state === "blocked").map((agent) => `${label}/${agent.type ?? UNKNOWN} permission`);

const sessionAndAgentNeeds = (session: BandSession, agents: readonly AgentActivity[], label: string): string[] => {
  const agentNeeds = blockedAgentNeeds(agents, label);
  const ownPromptIsAnAgents = session.status === "waiting_permission" && agentNeeds.length > 0;
  return [...(ownPromptIsAnAgents ? [] : sessionNeeds(session, label)), ...agentNeeds];
};

export function needsYouItems(
  sessions: readonly BandSession[],
  activity: Readonly<Record<string, SessionAgentActivity>>,
): string[] {
  return sessions.flatMap((session, index) => {
    return sessionAndAgentNeeds(session, agentsOf(activity, session.id), sessionLabel(session, index));
  });
}

const workingAgentsSuffix = (count: number): string => (count === 0 ? "" : ` +${count} agent${count === 1 ? "" : "s"}`);

export function workingItems(
  sessions: readonly BandSession[],
  activity: Readonly<Record<string, SessionAgentActivity>>,
): string[] {
  return sessions.flatMap((session, index) => {
    const working = agentsOf(activity, session.id).filter((agent) => agent.state === "working").length;
    const busy = session.status === "running" || working > 0;
    return busy ? [`${sessionLabel(session, index)}${workingAgentsSuffix(working)}`] : [];
  });
}

const section = (title: string, style: (text: string) => string, items: readonly string[]): Segment[] =>
  items.length === 0 ? [] : [seg(`${title} `, style), seg(items.join(SEPARATOR))];

export function attentionBandLine(
  sessions: readonly BandSession[],
  activity: Readonly<Record<string, SessionAgentActivity>>,
  width: number,
): string | null {
  const needs = section("Needs you", NEEDS_YOU_STYLE, needsYouItems(sessions, activity));
  const working = section("Working", WORKING_STYLE, workingItems(sessions, activity));
  if (needs.length === 0 && working.length === 0) return null;
  const gap = needs.length > 0 && working.length > 0 ? [seg("   ")] : [];
  return composeLine([seg(" "), ...needs, ...gap, ...working], width);
}
