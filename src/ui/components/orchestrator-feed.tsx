import React, { useSyncExternalStore } from "react";
import chalk from "chalk";
import { Box, Text, Transform } from "ink";
import { orchestratorStore, type ActivityLine, type OrchestratorPhase } from "../../orchestrator/orchestrator-store.js";
import { truncateToWidth } from "../../terminal/span-ansi.js";

// Feed lines change constantly and are all different. Ink caches the
// measurement of every distinct <Text> string forever (see terminal-view.tsx),
// so each row renders one constant placeholder and <Transform> swaps the real
// text in after layout.
const ROW_PLACEHOLDER = " ";

/** Rows of the feed. */
export const FEED_ROWS = 6;
/** Rows an error or stop message may take. */
const MESSAGE_ROWS = 5;

const PHASE_LABELS: Record<OrchestratorPhase, string> = {
  off: "off",
  starting: "starting",
  running: "on",
  restarting: "restarting",
  stopped: "stopped",
  error: "error",
};

function clock(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** One feed row as an ANSI string, at most `width` columns. */
export function feedRow(line: ActivityLine, width: number): string {
  const text = truncateToWidth(`${clock(line.at)} ${line.text}`, width);
  if (line.level === "error") return chalk.red(text);
  if (line.level === "refused") return chalk.yellow(text);
  return chalk.dim(text);
}

/** Break a message into at most `maxRows` rows of `width` columns, on spaces where possible. */
export function wrapMessage(message: string, width: number, maxRows: number): string[] {
  if (width <= 0) return [];
  const rows: string[] = [];
  let row = "";
  for (const word of message.split(/\s+/).filter(Boolean)) {
    let rest = word;
    while (rest.length > 0) {
      const candidate = row ? `${row} ${rest}` : rest;
      if (candidate.length <= width) {
        row = candidate;
        rest = "";
      } else if (row) {
        rows.push(row);
        row = "";
      } else {
        rows.push(rest.slice(0, width));
        rest = rest.slice(width);
      }
    }
  }
  if (row) rows.push(row);
  if (rows.length <= maxRows) return rows;
  const cut = rows.slice(0, maxRows);
  cut[maxRows - 1] = `${(cut[maxRows - 1] ?? "").slice(0, Math.max(0, width - 1))}…`;
  return cut;
}

const FeedRow = React.memo(function FeedRow({ ansi }: { ansi: string }): React.ReactElement {
  return (
    <Box flexDirection="row" height={1}>
      <Transform transform={() => ansi}>{ROW_PLACEHOLDER}</Transform>
    </Box>
  );
});

function useOrchestratorStore<T>(selector: (state: ReturnType<typeof orchestratorStore.getState>) => T): T {
  return useSyncExternalStore(orchestratorStore.subscribe, () => selector(orchestratorStore.getState()));
}

/**
 * Sidebar panel of the orchestrator: its state, why it is not running (if it
 * is not), and its last few actions. Renders nothing while the orchestrator
 * is off. Alt+L shows or hides the action list.
 */
export function OrchestratorFeed({ width }: { width: number }): React.ReactElement | null {
  const phase = useOrchestratorStore((s) => s.phase);
  const message = useOrchestratorStore((s) => s.message);
  const feedVisible = useOrchestratorStore((s) => s.feedVisible);
  const activity = useOrchestratorStore((s) => s.activity);

  if (phase === "off") return null;

  const innerWidth = Math.max(4, width - 2);
  const problem = phase === "error" || phase === "stopped" || phase === "restarting";
  const messageRows = problem && message ? wrapMessage(message, innerWidth, MESSAGE_ROWS) : [];
  const lines = feedVisible ? activity.slice(-FEED_ROWS) : [];

  return (
    <Box
      flexDirection="column"
      width={width}
      borderStyle="round"
      borderColor={phase === "error" ? "red" : "magenta"}
      flexShrink={0}
    >
      <Box justifyContent="space-between" height={1}>
        <Text color="magenta">Orchestrator</Text>
        <Text color={phase === "error" ? "red" : "gray"}>{PHASE_LABELS[phase]}</Text>
      </Box>
      {messageRows.map((row, i) => (
        <FeedRow key={`m${i}`} ansi={phase === "error" ? chalk.red(row) : chalk.yellow(row)} />
      ))}
      {feedVisible &&
        (lines.length === 0 ? (
          <Text dimColor>No activity yet</Text>
        ) : (
          // Keyed by row position so a new line updates rows in place.
          lines.map((line, i) => <FeedRow key={i} ansi={feedRow(line, innerWidth)} />)
        ))}
      <Text dimColor>{feedVisible ? "Alt+L hide" : "Alt+L activity"}</Text>
    </Box>
  );
}
