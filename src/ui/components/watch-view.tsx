// A teammate's session, read only: their terminal (or, for a session Flaio
// did not start, the conversation excerpts). Nothing typed here is sent.

import React, { useEffect, useState } from "react";
import { Box, Transform } from "ink";
import chalk from "chalk";
import type { ObservedTranscriptEvent } from "../../contracts/live-sessions.js";
import type { ScreenContent } from "../../terminal/screen-buffer.js";
import { spanLineToAnsi, truncateToWidth } from "../../terminal/span-ansi.js";
import type { RemoteScreen, TranscriptLog } from "../../relay/team/remote-view.js";
import type { WatchState } from "../../relay/team/team-store.js";
import { composeLine, seg } from "../line.js";

const PLACEHOLDER = " ";

function Line({ text }: { text: string }): React.ReactElement {
  return (
    <Box height={1}>
      <Transform transform={() => text}>{PLACEHOLDER}</Transform>
    </Box>
  );
}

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

/** Word-wrap `text` to `width` columns (long words are cut). */
export function wrapWords(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    const candidate = line ? `${line} ${word}` : word;
    if (candidate.length <= width) {
      line = candidate;
      continue;
    }
    if (line) lines.push(line);
    line = word.length > width ? truncateToWidth(word, width) : word;
  }
  if (line) lines.push(line);
  return lines;
}

/** The last `height` lines of a conversation, each event wrapped to `width`. */
export function transcriptLines(events: readonly ObservedTranscriptEvent[], width: number, height: number): string[] {
  const out: string[] = [];
  for (const event of events) {
    const label = event.role === "tool" ? `tool${event.toolName ? ` ${event.toolName}` : ""}` : event.role === "user" ? "person" : "agent";
    const style = ROLE_LABELS[event.role];
    const text = event.text.replace(/\s+/g, " ").trim();
    const room = Math.max(10, width - 2);
    out.push(style(truncateToWidth(` ${label}`, room)));
    for (const line of wrapWords(text, room).slice(0, 6)) out.push(` ${line}`);
    out.push("");
  }
  return out.slice(Math.max(0, out.length - height));
}

interface WatchViewProps {
  watch: WatchState;
  screen: RemoteScreen | null;
  transcript: TranscriptLog | null;
  columns: number;
  rows: number;
}

export function WatchView({ watch, screen, transcript, columns, rows }: WatchViewProps): React.ReactElement {
  const [content, setContent] = useState<ScreenContent>(() => screen?.getContent() ?? []);
  const [events, setEvents] = useState<readonly ObservedTranscriptEvent[]>(() => transcript?.list() ?? []);

  useEffect(() => {
    if (!screen) return;
    return screen.onChange((next) => setContent(next));
  }, [screen]);

  useEffect(() => {
    if (!transcript) return;
    return transcript.onChange((next) => setEvents([...next]));
  }, [transcript]);

  const width = Math.max(20, columns);
  const bodyHeight = Math.max(1, rows - 4);
  const owner = watch.owner === "you" ? "your" : `${watch.owner}'s`;
  const header = composeLine(
    [seg(" Read only", chalk.black.bgYellow.bold), seg(` ${owner} session · `, chalk.white), seg(watch.label, chalk.cyan.bold), ...(watch.encrypted ? [seg("  e2e", chalk.green)] : [])],
    width,
    [seg(PHASES[watch.phase]), seg(" ")],
  );

  let body: string[];
  if (watch.observed) {
    body = events.length > 0 ? transcriptLines(events, width, bodyHeight) : [chalk.dim(" Waiting for the conversation…")];
  } else if (watch.phase === "waiting_key" && content.length === 0) {
    body = [chalk.dim(" This session is end-to-end encrypted. Waiting for the owner's Flaio to share the key…")];
  } else if (watch.phase === "ended" && content.length === 0) {
    body = [chalk.dim(" The session ended, or you cannot watch it.")];
  } else {
    body = content.slice(0, bodyHeight).map((line) => spanLineToAnsi(line, width));
  }
  while (body.length < bodyHeight) body.push("");

  const footer = composeLine(
    [seg(" esc", chalk.yellow), seg(" back   "), seg("Nothing you type is sent: only the owner controls this session.", chalk.dim)],
    width,
    watch.dropped > 0 ? [seg(`${watch.dropped} chunks skipped `, chalk.dim)] : [],
  );

  return (
    <Box flexDirection="column" width={columns} height={rows} overflow="hidden">
      <Line text={header} />
      <Line text={chalk.gray("─".repeat(width))} />
      <Box flexDirection="column" height={bodyHeight}>
        {body.map((line, i) => (
          <Line key={i} text={line} />
        ))}
      </Box>
      <Line text={chalk.gray("─".repeat(width))} />
      <Line text={footer} />
    </Box>
  );
}
