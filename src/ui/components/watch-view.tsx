// A teammate's session, read only: their terminal (or, for a session Flaio
// did not start, the conversation excerpts). Nothing typed here is sent.

import React from "react";
import { Box } from "ink";
import chalk from "chalk";
import type { RemoteScreen, TranscriptLog } from "../../relay/team/remote-view.js";
import type { WatchState } from "../../relay/team/team-store.js";
import { useRemoteScreenContent, useTranscriptEvents } from "../hooks/use-remote-view.js";
import { watchBodyLines, watchFooterLine, watchHeaderLine } from "../watch-view-model.js";
import { AnsiLine } from "./ansi-line.js";

interface WatchViewProps {
  watch: WatchState;
  screen: RemoteScreen | null;
  transcript: TranscriptLog | null;
  columns: number;
  rows: number;
}

export function WatchView({ watch, screen, transcript, columns, rows }: WatchViewProps): React.ReactElement {
  const content = useRemoteScreenContent(screen);
  const events = useTranscriptEvents(transcript);
  const width = Math.max(20, columns);
  const bodyHeight = Math.max(1, rows - 4);
  const body = watchBodyLines({ watch, events, content, width, height: bodyHeight });
  const rule = chalk.gray("─".repeat(width));

  return (
    <Box flexDirection="column" width={columns} height={rows} overflow="hidden">
      <AnsiLine text={watchHeaderLine(watch, width)} />
      <AnsiLine text={rule} />
      <Box flexDirection="column" height={bodyHeight}>
        {body.map((line, i) => (
          <AnsiLine key={i} text={line} />
        ))}
      </Box>
      <AnsiLine text={rule} />
      <AnsiLine text={watchFooterLine(watch, width)} />
    </Box>
  );
}
