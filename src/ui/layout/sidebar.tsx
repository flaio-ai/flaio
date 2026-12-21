import React from "react";
import { Box, Text } from "ink";
import { SessionOverviewRow } from "../components/session-overview-row.js";
import { OrchestratorFeed } from "../components/orchestrator-feed.js";
import { StandaloneAgents } from "../components/standalone-agents.js";
import { orderSessionRows } from "../session-rows.js";
import { STEP_COLORS, STEP_GLYPHS } from "../plan-view.js";
import { closedStepsAfterRow, planLineFor, type SessionPlan } from "../session-plan.js";
import { truncateToWidth } from "../../terminal/span-ansi.js";
import type { SessionState } from "../../store/app-store.js";
import type { DetectedAgent } from "../../agents/agent-detector.js";
import type { SessionAgentActivity } from "../../contracts/agent-activity.js";
import { SubagentRows } from "../components/subagent-rows.js";
import { subagentRowLines } from "../subagent-rows.js";
import { useAgentActivityClock } from "../hooks/use-agent-activity.js";

interface SidebarProps {
  sessions: SessionState[];
  activeSessionId: string | null;
  width: number;
  detectedAgents: DetectedAgent[];
  /** The orchestrator's plan (◎ progress, ↳ steps, closed steps under it). */
  plan?: SessionPlan | null;
  subagents?: Readonly<Record<string, SessionAgentActivity>>;
  now?: number;
}

export function Sidebar({
  sessions,
  activeSessionId,
  width,
  detectedAgents,
  plan = null,
  subagents = {},
  now,
}: SidebarProps): React.ReactElement {
  const activityClock = useAgentActivityClock();
  // The orchestrator is pinned first with the sessions it started under it;
  // every row keeps its store position as its number (Alt+N).
  const rows = orderSessionRows(sessions);

  return (
    <Box
      flexDirection="column"
      width={width}
      borderStyle="round"
      borderColor="gray"
      paddingX={0}
      overflow="hidden"
    >
      <Box paddingX={1} marginBottom={1}>
        <Text bold color="cyan">
          Flaio
        </Text>
      </Box>

      {sessions.length === 0 ? (
        <Box paddingX={1}>
          <Text dimColor>No sessions</Text>
        </Box>
      ) : (
        rows.map(({ session, index, role }, i) => {
          // Steps whose session closed stay in the tree, after the last ↳ row.
          const closed = closedStepsAfterRow(rows, i, plan);
          return (
            <React.Fragment key={session.id}>
              <SessionOverviewRow
                session={session}
                index={index}
                role={role}
                isActive={session.id === activeSessionId}
                width={width - 2}
                planLine={planLineFor(session.id, role, plan)}
              />
              <SubagentRows lines={subagentRowLines(Object.values(subagents[session.id] ?? {}), width - 5, now ?? activityClock)} />
              {closed.map((step) => (
                <Box key={step.id} paddingX={1} marginLeft={1} height={1}>
                  <Text color={STEP_COLORS[step.status]}>{STEP_GLYPHS[step.status]} </Text>
                  <Text dimColor>{truncateToWidth(step.title, Math.max(4, width - 7))}</Text>
                </Box>
              ))}
            </React.Fragment>
          );
        })
      )}

      <OrchestratorFeed width={width - 2} />
      <Box flexGrow={1} />
      <StandaloneAgents agents={detectedAgents} width={width - 4} />
    </Box>
  );
}
