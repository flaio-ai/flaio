import chalk from "chalk";
import type { AgentActivity, AgentActivityState, AgentIo } from "../contracts/agent-activity.js";
import { composeLine, seg, type Style } from "./line.js";

export const UNKNOWN = "n/a";
export const SUBAGENT_ROWS_LIMIT = 4;

const READ_BLUE = "#3B82F6";
const NEEDS_YOU_ORANGE = "#FFA500";

export const SUBAGENT_STATE_GLYPHS: Readonly<Record<AgentActivityState, { glyph: string; style: Style }>> = {
  working: { glyph: "●", style: (text) => chalk.green(text) },
  blocked: { glyph: "■", style: (text) => chalk.hex(NEEDS_YOU_ORANGE)(text) },
  idle: { glyph: "○", style: (text) => chalk.gray(text) },
  done: { glyph: "✓", style: (text) => chalk.gray(text) },
  failed: { glyph: "✗", style: (text) => chalk.red(text) },
};

export const IO_PULSE_STYLES: Readonly<Record<AgentIo, Style>> = {
  read: (text) => chalk.hex(READ_BLUE)(text),
  write: (text) => chalk.yellow(text),
};

const PATH_LIKE = /^[~./]?[^\s]*\/[^\s]+$/;

export const subjectLabel = (subject: string | null): string => {
  if (subject === null) return UNKNOWN;
  return PATH_LIKE.test(subject) ? subject.split("/").filter(Boolean).at(-1) ?? subject : subject;
};

export const isPulsing = (agent: Pick<AgentActivity, "pulseUntil">, now: number): boolean =>
  agent.pulseUntil !== null && now < agent.pulseUntil;

const toolStyle = (agent: AgentActivity, now: number): Style | undefined =>
  isPulsing(agent, now) && agent.lastIo ? IO_PULSE_STYLES[agent.lastIo] : undefined;

export function subagentRowLine(agent: AgentActivity, width: number, now: number): string {
  const state = SUBAGENT_STATE_GLYPHS[agent.state];
  const left = [
    seg(state.glyph, state.style),
    seg(" "),
    seg(agent.type ?? UNKNOWN),
    seg(" "),
    seg(agent.lastTool ?? UNKNOWN, toolStyle(agent, now)),
    seg(" "),
    seg(subjectLabel(agent.lastSubject), (text) => chalk.dim(text)),
  ];
  return composeLine(left, width, [seg(String(agent.calls), (text) => chalk.dim(text))]);
}

const moreLine = (hidden: number, width: number): string => composeLine([seg(`+${hidden} more`, (text) => chalk.dim(text))], width);

const STATE_ORDER: Readonly<Record<AgentActivityState, number>> = { blocked: 0, working: 1, idle: 2, failed: 3, done: 4 };

export const agentsByAttention = (agents: readonly AgentActivity[]): AgentActivity[] =>
  [...agents].sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || a.startedAt - b.startedAt);

export function subagentRowLines(
  agents: readonly AgentActivity[],
  width: number,
  now: number,
  limit: number = SUBAGENT_ROWS_LIMIT,
): string[] {
  const ordered = agentsByAttention(agents);
  const shown = ordered.length > limit ? ordered.slice(0, limit - 1) : ordered;
  const hidden = agents.length - shown.length;
  return [...shown.map((agent) => subagentRowLine(agent, width, now)), ...(hidden > 0 ? [moreLine(hidden, width)] : [])];
}
