// The Team view as lines: "Needs you" (open items, then who answered what)
// and "Live now" (people and their sessions, orchestrators with their plan).
// Pure: the component only windows these lines to the screen and routes keys.

import chalk from "chalk";
import type { SessionAttentionKind } from "../contracts/live-sessions.js";
import type { NeedsYouItem } from "../relay/team/needs-you.js";
import type { AnsweredRecord, PendingAnswer } from "../relay/team/team-store.js";
import { ago, composeLine, seg, type Segment } from "./line.js";
import { closedSteps, planBar, planSummary, STEP_COLORS, STEP_GLYPHS } from "./plan-view.js";
import { ROW_MARKERS, type LiveRow, type PersonGroup } from "./team-rows.js";

export type Selectable = { kind: "need"; item: NeedsYouItem } | { kind: "session"; row: LiveRow };

export interface TeamLine {
  text: string;
  /** Index into `selectables` when the line can be selected. */
  select?: number;
}

export interface TeamViewModel {
  lines: TeamLine[];
  selectables: Selectable[];
  /** Line index of the selected entry (to keep it on screen). */
  selectedLine: number;
}

export interface TeamViewInput {
  needs: readonly NeedsYouItem[];
  answered: readonly AnsweredRecord[];
  pending: Readonly<Record<string, PendingAnswer>>;
  groups: readonly PersonGroup[];
  selected: number;
  width: number;
  now: number;
  /** Show at most this many answered entries. */
  answeredLimit?: number;
  /** Replaces the "no live sessions" line (e.g. when the stream was refused). */
  emptyNote?: string;
}

const KIND_GLYPHS: Record<SessionAttentionKind, { glyph: string; color: string }> = {
  question: { glyph: "?", color: "#FFA500" },
  approval: { glyph: "!", color: "#3B82F6" },
  ci_failed: { glyph: "✗", color: "red" },
  stuck: { glyph: "…", color: "yellow" },
};

const TONE_DOTS: Record<LiveRow["tone"], { glyph: string; color: string }> = {
  running: { glyph: "●", color: "green" },
  waiting: { glyph: "●", color: "#FFA500" },
  permission: { glyph: "■", color: "#3B82F6" },
  ended: { glyph: "○", color: "gray" },
  idle: { glyph: "○", color: "gray" },
};

const hex = (color: string) => (color.startsWith("#") ? chalk.hex(color) : (chalk as unknown as Record<string, (t: string) => string>)[color] ?? ((t: string) => t));
const dim = chalk.dim;
const sectionStyle = chalk.bold.gray;

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The actions the selected item offers, as the hint line under it. */
export function actionHints(item: NeedsYouItem): Segment[] {
  const key = chalk.yellow;
  switch (item.mode) {
    case "approval":
      return [seg("y", key), seg(" allow   "), seg("n", key), seg(" deny"), ...(item.attention.toolName ? [seg(`   ${item.attention.toolName}`, dim)] : [])];
    case "options": {
      const out: Segment[] = [];
      (item.attention.options ?? []).slice(0, 9).forEach((option, i) => {
        out.push(seg(`${i + 1}`, key), seg(` ${option}   `));
      });
      out.push(seg("r", key), seg(" reply"));
      return out;
    }
    case "text":
      return [seg("r", key), seg(" reply"), seg(" (or enter)", dim)];
    case "none":
      return [seg(item.note ?? "nothing to answer here", dim)];
  }
}

function needLines(item: NeedsYouItem, selected: boolean, now: number, pending: PendingAnswer | undefined): { left: Segment[]; right: Segment[]; extra: Segment[][] } {
  const { glyph, color } = KIND_GLYPHS[item.attention.kind];
  const cursor = selected ? seg(" › ", chalk.cyan.bold) : seg("   ");
  const textStyle = selected ? chalk.bold : (t: string) => t;
  const left: Segment[] = [cursor, seg(`${glyph} `, hex(color)), seg(oneLine(item.attention.text), textStyle)];
  const right: Segment[] = [
    seg(`${item.owner} · ${item.sessionLabel}`, item.mine ? chalk.white : chalk.cyan),
    seg(`  ${ago(item.attention.createdAt, now).padStart(3)}`, dim),
  ];
  const extra: Segment[][] = [];
  if (selected) {
    const hint: Segment[] = [seg("     "), ...actionHints(item)];
    if (pending?.state === "sending") hint.push(seg("   sending…", chalk.yellow));
    if (pending?.state === "failed") hint.push(seg(`   ${pending.error}`, chalk.red));
    extra.push(hint);
  } else if (pending?.state === "failed") {
    extra.push([seg("     "), seg(pending.error, chalk.red)]);
  }
  return { left, right, extra };
}

function answeredLine(record: AnsweredRecord, now: number): { left: Segment[]; right: Segment[] } {
  const answer = record.answer ? `"${oneLine(record.answer)}"` : "answered";
  const left: Segment[] = [
    seg("   "),
    seg("✓ ", chalk.green),
    seg(answer, chalk.white),
    seg(` by ${record.by}`, chalk.green),
    seg(` · ${oneLine(record.question)}`, dim),
  ];
  const right: Segment[] = [seg(`${record.owner} · ${record.sessionLabel}`, dim), seg(`  ${ago(record.at, now).padStart(3)}`, dim)];
  return { left, right };
}

function sessionLine(row: LiveRow, selected: boolean): { left: Segment[]; right: Segment[] } {
  const dot = TONE_DOTS[row.tone];
  const cursor = selected ? seg(" › ", chalk.cyan.bold) : seg("   ");
  const indent = row.role === "child" ? "    " : "  ";
  const markerColor = row.role === "plain" ? undefined : chalk.magenta;
  const nameStyle = row.role === "orchestrator" ? chalk.magenta.bold : selected ? chalk.bold : (t: string) => t;
  const left: Segment[] = [cursor, seg(indent), seg(ROW_MARKERS[row.role], markerColor), seg(row.label.padEnd(row.role === "child" ? 16 : 18), nameStyle)];
  if (row.role === "orchestrator" && row.plan && row.plan.steps.length > 0) {
    left.push(seg(" "), seg(planBar(row.plan, 8), chalk.magenta), seg(` ${planSummary(row.plan)}`, dim));
  } else if (row.stepTitle) {
    left.push(seg(" "), seg(oneLine(row.stepTitle), dim));
  }
  const right: Segment[] = [];
  if (row.needs > 0) right.push(seg(`! ${row.needs}  `, chalk.hex("#FFA500").bold));
  right.push(seg(row.activity, dim), seg(` ${dot.glyph}`, hex(dot.color)));
  if (!row.local) right.push(seg(row.observed ? "  view" : "  watch", dim));
  return { left, right };
}

export function buildTeamView({ needs, answered, pending, groups, selected, width, now, answeredLimit = 3, emptyNote }: TeamViewInput): TeamViewModel {
  const lines: TeamLine[] = [];
  const selectables: Selectable[] = [];
  let selectedLine = 0;
  const push = (left: Segment[], right: Segment[] = [], select?: number) => {
    lines.push({ text: composeLine(left, width, right), ...(select !== undefined ? { select } : {}) });
  };

  // ---- Needs you
  push([seg(" NEEDS YOU", sectionStyle), seg(needs.length > 0 ? ` ${needs.length}` : "", chalk.hex("#FFA500").bold)]);
  if (needs.length === 0) push([seg("   Nothing needs you right now.", dim)]);
  for (const item of needs) {
    const index = selectables.length;
    selectables.push({ kind: "need", item });
    const isSelected = index === selected;
    if (isSelected) selectedLine = lines.length;
    const { left, right, extra } = needLines(item, isSelected, now, pending[item.key]);
    push(left, right, index);
    for (const line of extra) push(line);
  }
  for (const record of answered.slice(0, answeredLimit)) {
    const { left, right } = answeredLine(record, now);
    push(left, right);
  }

  // ---- Live now
  push([]);
  push([seg(" LIVE NOW", sectionStyle)]);
  const total = groups.reduce((n, g) => n + g.rows.length, 0);
  // One empty state: no per-person headers when nobody has a session.
  if (total === 0) push([seg(emptyNote ?? "   No live sessions in this workspace. Ctrl+T starts one.", dim)]);
  for (const group of total === 0 ? [] : groups) {
    if (group.rows.length === 0 && !group.you) continue;
    const count = group.rows.length;
    push([seg("  "), seg(group.name, group.you ? chalk.white.bold : chalk.cyan.bold), seg(` · ${count} session${count === 1 ? "" : "s"}`, dim)]);
    if (group.you && count === 0) push([seg("      No sessions. Ctrl+T starts one.", dim)]);
    group.rows.forEach((row, i) => {
      const index = selectables.length;
      selectables.push({ kind: "session", row });
      if (index === selected) selectedLine = lines.length;
      const { left, right } = sessionLine(row, index === selected);
      push(left, right, index);
      // After an orchestrator's last child: the steps whose session has closed.
      const next = group.rows[i + 1];
      const lastOfTree = row.role !== "plain" && (!next || next.role !== "child");
      if (lastOfTree) {
        const orchestrator = [...group.rows.slice(0, i + 1)].reverse().find((r) => r.role === "orchestrator");
        for (const step of closedSteps(orchestrator?.plan)) {
          push([seg("         "), seg(`${STEP_GLYPHS[step.status]} `, hex(STEP_COLORS[step.status])), seg(oneLine(step.title), dim), seg(step.status === "done" || step.status === "failed" ? "  closed" : "  not started", dim)]);
        }
      }
    });
  }

  return { lines, selectables, selectedLine };
}

/** Lines `[start, end)` to show so the selected line stays visible. */
export function visibleWindow(total: number, selectedLine: number, height: number): [number, number] {
  if (total <= height) return [0, total];
  const start = Math.min(Math.max(0, selectedLine - Math.floor(height / 3)), total - height);
  return [start, start + height];
}
