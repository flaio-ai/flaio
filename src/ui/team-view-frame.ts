// The Team view's frame: header, status line and footer, and how the
// selection moves. Pure: the component only draws and routes keys.

import chalk from "chalk";
import type { TeamState } from "../relay/team/team-store.js";
import { composeLine, seg } from "./line.js";
import type { TeamViewMode } from "./team-reply.js";
import type { PersonGroup } from "./team-rows.js";

const STATUS_DOTS: Record<TeamState["status"], string> = {
  live: chalk.green("● live"),
  connecting: chalk.yellow("◐ connecting"),
  error: chalk.red("● offline"),
  off: chalk.gray("○ off"),
};

/** Replaces the "no live sessions" line when the stream failed and nothing is listed. */
export const STREAM_UNAVAILABLE_NOTE = "   Teammates' sessions are not available (see above).";

/** " Team · Acme" with how many people and sessions are live and the connection status. */
export function teamHeaderLine(workspaceName: string | null, status: TeamState["status"], groups: readonly PersonGroup[], width: number): string {
  const people = groups.filter((g) => g.rows.length > 0).length;
  const sessionCount = groups.reduce((n, g) => n + g.rows.length, 0);
  return composeLine(
    [seg(" Team", chalk.cyan.bold), seg(workspaceName ? ` · ${workspaceName}` : "", chalk.white)],
    width,
    [seg(`${people} ${people === 1 ? "person" : "people"} · ${sessionCount} live   `, chalk.dim), seg(STATUS_DOTS[status]), seg(" ")],
  );
}

/** The error in red under the header, or a rule. */
export function teamStatusLine(error: string | null, width: number): string {
  return error ? composeLine([seg(` ${error}`, chalk.red)], width) : chalk.gray("─".repeat(width));
}

/** The reply being typed, or the key hints. */
export function teamFooterLine(mode: TeamViewMode, width: number): string {
  if (mode.kind === "reply") {
    const owner = mode.item.owner === "you" ? "your" : `${mode.item.owner}'s`;
    return composeLine(
      [seg(` Reply to ${owner} ${mode.item.sessionLabel}: `, chalk.cyan), seg(mode.text), seg("▌", chalk.cyan)],
      width,
      [seg("enter send · esc cancel ", chalk.dim)],
    );
  }
  return composeLine(
    [
      seg(" j/k", chalk.yellow),
      seg(" move  "),
      seg("enter", chalk.yellow),
      seg(" answer/open  "),
      seg("1-9", chalk.yellow),
      seg(" option  "),
      seg("y/n", chalk.yellow),
      seg(" approve  "),
      seg("r", chalk.yellow),
      seg(" reply  "),
      seg("esc", chalk.yellow),
      seg(" back"),
    ],
    width,
    [seg("Alt+T ", chalk.dim)],
  );
}

/** The selection kept on an existing entry when the list shrinks. */
export function clampSelection(selected: number, count: number): number {
  return Math.max(0, Math.min(selected, count - 1));
}

/** One entry down, stopping at the last. */
export function selectionDown(selected: number, count: number): number {
  return Math.max(0, Math.min(count - 1, Math.min(selected, count - 1) + 1));
}

/** One entry up, stopping at the first. */
export function selectionUp(selected: number, count: number): number {
  return Math.max(0, Math.min(selected, count - 1) - 1);
}
