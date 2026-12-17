// The Team view (Alt+T): what needs you, and everyone's live sessions in the
// current workspace. Keyboard only: j/k move, Enter answers or opens, digits
// pick an option, y/n approve your own prompts, r replies, Esc goes back.

import React, { useEffect, useState } from "react";
import { Box, useInput } from "ink";
import chalk from "chalk";
import type { AttentionAnswer } from "../../contracts/live-sessions.js";
import { answerForKey, canReplyWithText, type NeedsYouItem } from "../../relay/team/needs-you.js";
import { answerItem, endWatch, watchSession } from "../../relay/team/index.js";
import type { RemoteScreen, TranscriptLog } from "../../relay/team/remote-view.js";
import { useClock } from "../hooks/use-clock.js";
import { useLatestState } from "../hooks/use-latest-state.js";
import { useTeamView } from "../hooks/use-team-view.js";
import { visibleWindow } from "../team-view-model.js";
import { LIST_MODE, replyKey, type TeamViewMode } from "../team-reply.js";
import { selectionDown, selectionUp, teamFooterLine, teamHeaderLine, teamStatusLine } from "../team-view-frame.js";
import { AnsiLine } from "./ansi-line.js";
import { WatchView } from "./watch-view.js";

interface TeamViewProps {
  columns: number;
  rows: number;
  onClose: () => void;
  /** Switch the shell to one of this process's sessions. */
  onOpenLocal: (sessionId: string) => void;
  /** Fixed clock (captures, tests). */
  now?: number;
  /** Answer router (default: local session or the relay). */
  answer?: (item: NeedsYouItem, answer: AttentionAnswer) => void;
  /** Start a read-only watch (default: the Team connection). */
  watch?: typeof watchSession;
}

type Watching = { screen: RemoteScreen | null; transcript: TranscriptLog | null };

export function TeamView({ columns, rows, onClose, onOpenLocal, now, answer: answerItemProp = answerItem, watch = watchSession }: TeamViewProps): React.ReactElement {
  const [rawSelected, setSelected] = useState(0);
  // Keys can arrive faster than renders: read the mode through `latestMode`.
  const [mode, latestMode, setMode] = useLatestState<TeamViewMode>(LIST_MODE);
  const [watching, setWatching] = useState<Watching | null>(null);
  const width = Math.max(20, columns);
  const { team, groups, model, selected } = useTeamView(rawSelected, width, useClock(now));
  const current = model.selectables[selected] ?? null;
  const count = model.selectables.length;

  // Leaving the view ends any watch.
  useEffect(() => () => endWatch(), []);

  useInput((input, key) => {
    if (team.watch) {
      if (key.escape || input === "q") {
        endWatch();
        setWatching(null);
      }
      return;
    }
    const reply = latestMode();
    if (reply.kind === "reply") {
      const { next, send } = replyKey(reply, input, key);
      if (send) answerItemProp(reply.item, { type: "text", text: send });
      if (next !== reply) setMode(next);
      return;
    }

    if (key.escape) {
      onClose();
      return;
    }
    if (input === "j" || key.downArrow) {
      setSelected((s) => selectionDown(s, count));
      return;
    }
    if (input === "k" || key.upArrow) {
      setSelected((s) => selectionUp(s, count));
      return;
    }
    if (input === "g") {
      setSelected(0);
      return;
    }
    if (!current) return;

    if (current.kind === "need") {
      const item = current.item;
      const answer = answerForKey(item, input);
      if (answer) {
        answerItemProp(item, answer);
        return;
      }
      if ((input === "r" || key.return) && canReplyWithText(item)) {
        setMode({ kind: "reply", item, text: "" });
      }
      return;
    }

    if (key.return || input === "o") {
      const row = current.row;
      if (row.local) {
        onOpenLocal(row.sessionId);
        return;
      }
      if (row.remote) setWatching(watch(row.remote));
    }
  });

  if (team.watch) {
    return (
      <WatchView
        watch={team.watch}
        screen={watching?.screen ?? null}
        transcript={watching?.transcript ?? null}
        columns={columns}
        rows={rows}
      />
    );
  }

  const bodyHeight = Math.max(1, rows - 4);
  const [start, end] = visibleWindow(model.lines.length, model.selectedLine, bodyHeight);
  const body = model.lines.slice(start, end);

  return (
    <Box flexDirection="column" width={columns} height={rows} overflow="hidden">
      <AnsiLine text={teamHeaderLine(team.workspaceName, team.status, groups, width)} />
      <AnsiLine text={teamStatusLine(team.error, width)} />
      <Box flexDirection="column" height={bodyHeight}>
        {body.map((line, i) => (
          <AnsiLine key={start + i} text={line.text} />
        ))}
      </Box>
      <AnsiLine text={chalk.gray("─".repeat(width))} />
      <AnsiLine text={teamFooterLine(mode, width)} />
    </Box>
  );
}
