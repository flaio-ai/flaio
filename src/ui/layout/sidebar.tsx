import React from "react";
import { Box, Text } from "ink";
import { SessionOverviewRow } from "../components/session-overview-row.js";
import { OrchestratorFeed } from "../components/orchestrator-feed.js";
import { StandaloneAgents } from "../components/standalone-agents.js";
import { orderSessionRows } from "../session-rows.js";
import { closedSteps, planBar, planSummary, stepForSession, stepLine, STEP_COLORS, STEP_GLYPHS } from "../plan-view.js";
import { truncateToWidth } from "../../terminal/span-ansi.js";
import type { OrchestratorPlan } from "../../contracts/live-sessions.js";
import type { SessionState } from "../../store/app-store.js";
import type { DetectedAgent } from "../../agents/agent-detector.js";

interface SidebarProps {
  sessions: SessionState[];
  activeSessionId: string | null;
  width: number;
  detectedAgents: DetectedAgent[];
  /** The orchestrator's plan (◎ progress, ↳ steps, closed steps under it). */
  plan?: { sessionId: string; plan: OrchestratorPlan } | null;
}

/** Second line of a row from the plan, or null to keep `agent · activity`. */
export function planLineFor(
  sessionId: string,
  role: string,
  plan: { sessionId: string; plan: OrchestratorPlan } | null | undefined,
): string | null {
  if (!plan || plan.plan.steps.length === 0) return null;
  if (role === "orchestrator" && sessionId === plan.sessionId) return `${planBar(plan.plan, 4)} ${planSummary(plan.plan)}`;
  if (role === "child") {
    const step = stepForSession(plan.plan, sessionId);
    return step ? stepLine(step) : null;
  }
  return null;
}

export function Sidebar({
  sessions,
  activeSessionId,
  width,
  detectedAgents,
  plan = null,
}: SidebarProps): React.ReactElement {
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
          const next = rows[i + 1];
          // Steps whose session closed stay in the tree, after the last ↳ row.
          const endsTree = plan && (role === "orchestrator" || role === "child") && (!next || next.role !== "child");
          const closed = endsTree ? closedSteps(plan.plan) : [];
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
