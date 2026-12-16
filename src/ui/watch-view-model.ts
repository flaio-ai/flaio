// A watched session as lines: header, body (terminal screen or conversation
// excerpts) and footer. Pure: WatchView only draws them.

import chalk from "chalk";
import type { ObservedTranscriptEvent } from "../contracts/live-sessions.js";
import type { ScreenContent } from "../terminal/screen-buffer.js";
import { spanLineToAnsi, truncateToWidth } from "../terminal/span-ansi.js";
import type { WatchState } from "../relay/team/team-store.js";
import { composeLine, seg } from "./line.js";

const PHASES: Record<WatchState["phase"], string> = {
  joining: chalk.yellow("◐ joining"),
  live: chalk.green("● live"),
  waiting_key: chalk.yellow("◐ waiting for the key"),
  ended: chalk.gray("○ ended"),
};

const ROLE_LABELS: Record<ObservedTranscriptEvent["role"], (t: string) => string> = {
  user: chalk.cyan,
  assistant: chalk.hex("#D97757"),
  tool: chalk.gray,
};

/** Lines of an event's text shown at most. */
const EVENT_LINES_MAX = 6;

interface Wrapping {
  lines: string[];
  line: string;
}

const addWord =
  (width: number) =>
  ({ lines, line }: Wrapping, word: string): Wrapping => {
    const candidate = line ? `${line} ${word}` : word;
    if (candidate.length <= width) return { lines, line: candidate };
    return { lines: line ? [...lines, line] : lines, line: word.length > width ? truncateToWidth(word, width) : word };
  };

/** Word-wrap `text` to `width` columns (long words are cut). */
export function wrapWords(text: string, width: number): string[] {
  const { lines, line } = text.split(" ").reduce(addWord(width), { lines: [], line: "" });
  return line ? [...lines, line] : lines;
}

function eventLabel(event: ObservedTranscriptEvent): string {
  if (event.role === "tool") return `tool${event.toolName ? ` ${event.toolName}` : ""}`;
  return event.role === "user" ? "person" : "agent";
}

/** One event: its styled label, its wrapped text, then a blank line. */
function eventLines(event: ObservedTranscriptEvent, width: number): string[] {
  const room = Math.max(10, width - 2);
  const text = event.text.replace(/\s+/g, " ").trim();
  const label = ROLE_LABELS[event.role](truncateToWidth(` ${eventLabel(event)}`, room));
  const body = wrapWords(text, room)
    .slice(0, EVENT_LINES_MAX)
    .map((line) => ` ${line}`);
  return [label, ...body, ""];
}

/** The last `height` lines of a conversation, each event wrapped to `width`. */
export function transcriptLines(events: readonly ObservedTranscriptEvent[], width: number, height: number): string[] {
  const lines = events.flatMap((event) => eventLines(event, width));
  return lines.slice(Math.max(0, lines.length - height));
}

export function watchHeaderLine(watch: WatchState, width: number): string {
  const owner = watch.owner === "you" ? "your" : `${watch.owner}'s`;
  return composeLine(
    [
      seg(" Read only", chalk.black.bgYellow.bold),
      seg(` ${owner} session · `, chalk.white),
      seg(watch.label, chalk.cyan.bold),
      ...(watch.encrypted ? [seg("  e2e", chalk.green)] : []),
    ],
    width,
    [seg(PHASES[watch.phase]), seg(" ")],
  );
}

export function watchFooterLine(watch: WatchState, width: number): string {
  return composeLine(
    [seg(" esc", chalk.yellow), seg(" back   "), seg("Nothing you type is sent: only the owner controls this session.", chalk.dim)],
    width,
    watch.dropped > 0 ? [seg(`${watch.dropped} chunks skipped `, chalk.dim)] : [],
  );
}

export interface WatchBodyInput {
  watch: WatchState;
  events: readonly ObservedTranscriptEvent[];
  content: ScreenContent;
  width: number;
  height: number;
}

/** What the body shows, before padding: the conversation, a waiting or ended note, or the screen. */
function watchBodyContent({ watch, events, content, width, height }: WatchBodyInput): string[] {
  if (watch.observed) {
    return events.length > 0 ? transcriptLines(events, width, height) : [chalk.dim(" Waiting for the conversation…")];
  }
  if (watch.phase === "waiting_key" && content.length === 0) {
    return [chalk.dim(" This session is end-to-end encrypted. Waiting for the owner's Flaio to share the key…")];
  }
  if (watch.phase === "ended" && content.length === 0) return [chalk.dim(" The session ended, or you cannot watch it.")];
  return content.slice(0, height).map((line) => spanLineToAnsi(line, width));
}

/** The body lines, padded with blank lines to at least `height`. */
export function watchBodyLines(input: WatchBodyInput): string[] {
  const body = watchBodyContent(input);
  return [...body, ...Array.from({ length: Math.max(0, input.height - body.length) }, () => "")];
}
