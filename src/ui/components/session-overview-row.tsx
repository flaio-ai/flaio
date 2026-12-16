import React from "react";
import path from "node:path";
import chalk from "chalk";
import { Box, Text, Transform } from "ink";
import type { SessionState } from "../../store/app-store.js";
import { truncateToWidth } from "../../terminal/span-ansi.js";
import { useSpinner } from "../hooks/use-spinner.js";
import { STATUS_INDICATORS } from "./agent-tab.js";
import { ROLE_MARKERS, type SessionRowRole } from "../session-rows.js";

// Ink caches the measurement of every distinct <Text> string forever (see
// terminal-view.tsx). The "what is it doing" line changes all the time (tool
// names, statuses), so it is drawn through <Transform> over one constant
// placeholder and never reaches that cache.
const ROW_PLACEHOLDER = " ";

// Short on purpose: the sidebar leaves about 20 columns for "agent · activity".
const DETAIL_LABELS: Record<string, string> = {
  thinking: "thinking",
  tool_use: "tool",
  writing: "writing",
  subagent: "subagent",
  compacting: "compacting",
  general: "working",
  prompt: "waiting",
  idle_timeout: "idle",
  ask_question: "asking",
  task_completed: "done",
  tool_approval: "permission",
};

const STATUS_LABELS: Record<SessionState["status"], string> = {
  idle: "idle",
  starting: "starting",
  running: "working",
  waiting_input: "waiting",
  waiting_permission: "permission",
  exited: "exited",
};

/** What a session is doing right now, in a word or two: the current tool, else its detailed status. */
export function describeSessionActivity(
  session: Pick<SessionState, "status" | "detailedStatus" | "currentTool" | "exitCode">,
): string {
  if (session.status === "exited") {
    if (session.exitCode === 0) return "finished";
    return session.exitCode === undefined ? "exited" : `exit ${session.exitCode}`;
  }
  if (session.status === "waiting_permission") {
    return session.currentTool ? `permission: ${session.currentTool}` : "permission";
  }
  if (session.status === "running" && session.currentTool) return session.currentTool;
  const detailed = session.detailedStatus;
  // The detailed status can lag behind the status; only use it when they agree.
  if (detailed && detailed.state === session.status && "detail" in detailed) {
    return DETAIL_LABELS[detailed.detail] ?? detailed.detail;
  }
  return STATUS_LABELS[session.status];
}

/**
 * Replaces the agent name on the second line where the origin matters more
 * than the driver: a job session, or a session whose orchestrator has ended.
 * Children of a running orchestrator are shown under it with a "↳" marker,
 * so they keep `agent · activity`.
 */
const ORIGIN_LABEL: Partial<Record<SessionRowRole, string>> = {
  orphan: "orch ended",
  job: "job",
};

/** Second line of an overview row: `agent · what it is doing` (or `job · ...`), cut to the row width. */
export function overviewDetailLine(session: SessionState, width: number, role: SessionRowRole = "plain"): string {
  const who = ORIGIN_LABEL[role] ?? session.driverName;
  return truncateToWidth(`${who} · ${describeSessionActivity(session)}`, Math.max(0, width));
}

function SpinnerSymbol({ color }: { color: string }): React.ReactElement {
  const frame = useSpinner();
  return <Text color={color}>{frame}</Text>;
}

interface SessionOverviewRowProps {
  session: SessionState;
  /** Position of the session in the store (Alt+N jumps to it). */
  index: number;
  isActive: boolean;
  width: number;
  /** Orchestrator, a session it started, a job worker or a plain session (default). */
  role?: SessionRowRole;
  /**
   * Second line from the orchestrator's plan, replacing `agent · activity`:
   * progress on the ◎ row ("▰▰▱▱ 2/4 done"), the step on a ↳ row ("▸ Add login").
   */
  planLine?: string | null;
}

const MARKER_COLORS: Record<SessionRowRole, string | undefined> = {
  orchestrator: "magenta",
  child: "magenta",
  orphan: "gray",
  job: "cyan",
  plain: undefined,
};

function SessionOverviewRowInner({ session, index, isActive, width, role = session.isOrchestrator ? "orchestrator" : "plain", planLine = null }: SessionOverviewRowProps): React.ReactElement {
  const indicator =
    session.status === "exited"
      ? session.exitCode === 0
        ? { symbol: "✓", color: "green" }
        : { symbol: "○", color: "red" }
      : STATUS_INDICATORS[session.status];

  // borders take 2 columns; index + space take 2 or 3; the status symbol takes 2
  const innerWidth = Math.max(8, width - 2);
  const label = `${index + 1} `;
  // A session the orchestrator started sits one column in, under it.
  const indent = role === "child" ? 1 : 0;
  const rowWidth = width - indent;
  const marker = ROLE_MARKERS[role];
  const maxName = Math.max(4, innerWidth - indent - label.length - marker.length - 2);
  const rawName = session.isOrchestrator ? "Orchestrator" : path.basename(session.cwd) || session.cwd;
  const name = truncateToWidth(rawName, maxName);
  const detail = planLine
    ? (role === "orchestrator" ? chalk.magenta : chalk.dim)(truncateToWidth(planLine, Math.max(0, innerWidth - indent)))
    : chalk.dim(overviewDetailLine(session, innerWidth - indent, role));
  const borderColor = isActive ? "cyan" : session.isOrchestrator ? "magenta" : "gray";

  return (
    <Box borderStyle="round" borderColor={borderColor} width={rowWidth} marginLeft={indent} flexDirection="column" flexShrink={0}>
      <Box justifyContent="space-between" width="100%" height={1}>
        <Box>
          <Text color="gray">{label}</Text>
          {marker !== "" && <Text color={MARKER_COLORS[role]}>{marker}</Text>}
          <Text bold={isActive || session.isOrchestrator} color={session.isOrchestrator ? "magenta" : isActive ? "white" : undefined}>
            {name}
          </Text>
        </Box>
        {session.status === "running" ? (
          <SpinnerSymbol color={indicator.color} />
        ) : (
          <Text color={indicator.color}>{indicator.symbol}</Text>
        )}
      </Box>
      <Box flexDirection="row" height={1}>
        <Transform transform={() => detail}>{ROW_PLACEHOLDER}</Transform>
      </Box>
    </Box>
  );
}

export const SessionOverviewRow = React.memo(SessionOverviewRowInner);
