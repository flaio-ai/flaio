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
    case "options":
      return [
        ...(item.attention.options ?? []).slice(0, 9).flatMap((option, i) => [seg(`${i + 1}`, key), seg(` ${option}   `)]),
        seg("r", key),
        seg(" reply"),
      ];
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
  return { left, right, extra: needExtraLines(item, selected, pending) };
}

/** Under a need: the action hints with the answer's progress when selected, else only a failed answer's error. */
function needExtraLines(item: NeedsYouItem, selected: boolean, pending: PendingAnswer | undefined): Segment[][] {
  if (selected) {
    return [
      [
        seg("     "),
        ...actionHints(item),
        ...(pending?.state === "sending" ? [seg("   sending…", chalk.yellow)] : []),
        ...(pending?.state === "failed" ? [seg(`   ${pending.error}`, chalk.red)] : []),
      ],
    ];
  }
  return pending?.state === "failed" ? [[seg("     "), seg(pending.error, chalk.red)]] : [];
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
  const left: Segment[] = [
    cursor,
    seg(indent),
    seg(ROW_MARKERS[row.role], markerColor),
    seg(row.label.padEnd(row.role === "child" ? 16 : 18), nameStyle),
    ...sessionDetail(row),
  ];
  const right: Segment[] = [
    ...(row.needs > 0 ? [seg(`! ${row.needs}  `, chalk.hex("#FFA500").bold)] : []),
    seg(row.activity, dim),
    seg(` ${dot.glyph}`, hex(dot.color)),
    ...(row.local ? [] : [seg(row.observed ? "  view" : "  watch", dim)]),
  ];
  return { left, right };
}

/** After the name: an orchestrator's plan progress, or the step a ↳ row runs. */
function sessionDetail(row: LiveRow): Segment[] {
  if (row.role === "orchestrator" && row.plan && row.plan.steps.length > 0) {
    return [seg(" "), seg(planBar(row.plan, 8), chalk.magenta), seg(` ${planSummary(row.plan)}`, dim)];
  }
  return row.stepTitle ? [seg(" "), seg(oneLine(row.stepTitle), dim)] : [];
}

interface LineDraft {
  left: Segment[];
  right?: Segment[];
  /** Index into `selectables` when the line can be selected. */
  select?: number;
}

const plainLine = (left: Segment[]): LineDraft => ({ left });

function needsSection(
  { needs, answered, pending, selected, now }: Pick<TeamViewInput, "needs" | "answered" | "pending" | "selected" | "now">,
  answeredLimit: number,
): LineDraft[] {
  const header = plainLine([seg(" NEEDS YOU", sectionStyle), seg(needs.length > 0 ? ` ${needs.length}` : "", chalk.hex("#FFA500").bold)]);
  const empty = needs.length === 0 ? [plainLine([seg("   Nothing needs you right now.", dim)])] : [];
  const items = needs.flatMap((item, index) => {
    const { left, right, extra } = needLines(item, index === selected, now, pending[item.key]);
    return [{ left, right, select: index }, ...extra.map(plainLine)];
  });
  const answers = answered.slice(0, answeredLimit).map((record) => answeredLine(record, now));
  return [header, ...empty, ...items, ...answers];
}

/** An orchestrator's steps whose session has closed, shown after the last row of its tree. */
function closedStepLines(rows: readonly LiveRow[], index: number): LineDraft[] {
  const row = rows[index];
  const next = rows[index + 1];
  const lastOfTree = row.role !== "plain" && (!next || next.role !== "child");
  if (!lastOfTree) return [];
  const orchestrator = [...rows.slice(0, index + 1)].reverse().find((r) => r.role === "orchestrator");
  return closedSteps(orchestrator?.plan).map((step) =>
    plainLine([
      seg("         "),
      seg(`${STEP_GLYPHS[step.status]} `, hex(STEP_COLORS[step.status])),
      seg(oneLine(step.title), dim),
      seg(step.status === "done" || step.status === "failed" ? "  closed" : "  not started", dim),
    ]),
  );
}

function personLines(group: PersonGroup, firstIndex: number, selected: number): LineDraft[] {
  const count = group.rows.length;
  const header = plainLine([seg("  "), seg(group.name, group.you ? chalk.white.bold : chalk.cyan.bold), seg(` · ${count} session${count === 1 ? "" : "s"}`, dim)]);
  const empty = group.you && count === 0 ? [plainLine([seg("      No sessions. Ctrl+T starts one.", dim)])] : [];
  const rows = group.rows.flatMap((row, i) => {
    const index = firstIndex + i;
    const { left, right } = sessionLine(row, index === selected);
    return [{ left, right, select: index }, ...closedStepLines(group.rows, i)];
  });
  return [header, ...empty, ...rows];
}

function liveSection(groups: readonly PersonGroup[], firstIndex: number, selected: number, emptyNote: string | undefined): LineDraft[] {
  const heading = [plainLine([]), plainLine([seg(" LIVE NOW", sectionStyle)])];
  const total = groups.reduce((n, g) => n + g.rows.length, 0);
  // One empty state: no per-person headers when nobody has a session.
  if (total === 0) return [...heading, plainLine([seg(emptyNote ?? "   No live sessions in this workspace. Ctrl+T starts one.", dim)])];
  const firstIndexes = groups.map((_, i) => firstIndex + groups.slice(0, i).reduce((n, g) => n + g.rows.length, 0));
  const people = groups.flatMap((group, i) => (group.rows.length === 0 && !group.you ? [] : personLines(group, firstIndexes[i], selected)));
  return [...heading, ...people];
}

const renderLine =
  (width: number) =>
  ({ left, right = [], select }: LineDraft): TeamLine => ({ text: composeLine(left, width, right), ...(select !== undefined ? { select } : {}) });

export function buildTeamView({ needs, answered, pending, groups, selected, width, now, answeredLimit = 3, emptyNote }: TeamViewInput): TeamViewModel {
  const selectables: Selectable[] = [
    ...needs.map((item): Selectable => ({ kind: "need", item })),
    ...groups.flatMap((group) => group.rows.map((row): Selectable => ({ kind: "session", row }))),
  ];
  const drafts = [...needsSection({ needs, answered, pending, selected, now }, answeredLimit), ...liveSection(groups, needs.length, selected, emptyNote)];
  const lines = drafts.map(renderLine(width));
  const selectedIndex = lines.findIndex((line) => line.select === selected);
  return { lines, selectables, selectedLine: Math.max(0, selectedIndex) };
}

/** Lines `[start, end)` to show so the selected line stays visible. */
export function visibleWindow(total: number, selectedLine: number, height: number): [number, number] {
  if (total <= height) return [0, total];
  const start = Math.min(Math.max(0, selectedLine - Math.floor(height / 3)), total - height);
  return [start, start + height];
}
