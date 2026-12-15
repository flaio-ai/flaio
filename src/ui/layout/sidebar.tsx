import React from "react";
import { Box, Text } from "ink";
import { SessionOverviewRow } from "../components/session-overview-row.js";
import { OrchestratorFeed } from "../components/orchestrator-feed.js";
import { StandaloneAgents } from "../components/standalone-agents.js";
import { orderSessionRows } from "../session-rows.js";
import type { SessionState } from "../../store/app-store.js";
import type { DetectedAgent } from "../../agents/agent-detector.js";

interface SidebarProps {
  sessions: SessionState[];
  activeSessionId: string | null;
  width: number;
  detectedAgents: DetectedAgent[];
}

export function Sidebar({
  sessions,
  activeSessionId,
  width,
  detectedAgents,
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
        rows.map(({ session, index, role }) => (
          <SessionOverviewRow
            key={session.id}
            session={session}
            index={index}
            role={role}
            isActive={session.id === activeSessionId}
            width={width - 2}
          />
        ))
      )}

      <OrchestratorFeed width={width - 2} />
      <Box flexGrow={1} />
      <StandaloneAgents agents={detectedAgents} width={width - 4} />
    </Box>
  );
}
