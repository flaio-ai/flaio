import React from "react";
import path from "node:path";
import { Box } from "ink";
import { Sidebar } from "./sidebar.js";
import { MainPane } from "./main-pane.js";
import { StatusBar } from "./status-bar.js";
import { AgentTab } from "../components/agent-tab.js";
import { ROLE_MARKERS, orderSessionRows, sessionOriginLabel } from "../session-rows.js";
import type { AgentSession } from "../../agents/agent-session.js";
import type { SessionState } from "../../store/app-store.js";
import type { DetectedAgent } from "../../agents/agent-detector.js";
import { useLocalLive } from "../hooks/use-team.js";
import { activePlanLabel } from "../session-plan.js";
import { useAgentActivity } from "../hooks/use-agent-activity.js";
import { attentionBandLine } from "../attention-band.js";
import { AttentionBand } from "../components/attention-band.js";

interface ShellProps {
  sessions: SessionState[];
  activeSessionId: string | null;
  activeInstance: AgentSession | null;
  sidebarVisible: boolean;
  columns: number;
  rows: number;
  detectedAgents: DetectedAgent[];
  portalConnected: boolean;
}

const SIDEBAR_WIDTH = 24;

function TopTabs({
  sessions,
  activeSessionId,
}: {
  sessions: SessionState[];
  activeSessionId: string | null;
}): React.ReactElement {
  return (
    <Box height={3} flexDirection="row" flexWrap="wrap">
      {orderSessionRows(sessions).map(({ session, index, role }) => (
        <AgentTab
          key={session.id}
          name={`${ROLE_MARKERS[role]}${session.isOrchestrator ? "Orchestrator" : path.basename(session.cwd)}`}
          status={session.status}
          isActive={session.id === activeSessionId}
          index={index}
          exitCode={session.exitCode}
          accent={session.isOrchestrator ? "magenta" : undefined}
        />
      ))}
    </Box>
  );
}

export function Shell({
  sessions,
  activeSessionId,
  activeInstance,
  sidebarVisible,
  columns,
  rows,
  detectedAgents,
  portalConnected,
}: ShellProps): React.ReactElement {
  const statusBarHeight = 1;
  const activeSessionState = sessions.find((s) => s.id === activeSessionId);
  const { plan } = useLocalLive();
  const planLabel = activePlanLabel(activeSessionState, plan);
  const activity = useAgentActivity();
  const bandLine = attentionBandLine(sessions, activity.sessions, columns);
  const bandHeight = bandLine === null ? 0 : 1;

  // Responsive: if terminal is narrow, use top tabs instead of sidebar
  const useTopTabs = columns < 100;
  const showSidebar = sidebarVisible && !useTopTabs;
  const showTopTabs = sidebarVisible && useTopTabs;

  const topTabsHeight = showTopTabs ? 3 : 0;
  const mainHeight = rows - statusBarHeight - topTabsHeight - bandHeight;
  const mainWidth = showSidebar ? columns - SIDEBAR_WIDTH : columns;

  return (
    <Box flexDirection="column" width={columns} height={rows} overflow="hidden">
      {showTopTabs && (
        <TopTabs sessions={sessions} activeSessionId={activeSessionId} />
      )}

      {bandLine !== null && <AttentionBand line={bandLine} />}

      <Box flexDirection="row" height={mainHeight}>
        {showSidebar && (
          <Sidebar
            sessions={sessions}
            activeSessionId={activeSessionId}
            width={SIDEBAR_WIDTH}
            detectedAgents={detectedAgents}
            plan={plan}
            subagents={activity.sessions}
            now={activity.clock}
          />
        )}

        <MainPane
          session={activeInstance}
          sessionState={activeSessionState}
          width={mainWidth}
          height={mainHeight}
          portalConnected={portalConnected}
          originLabel={planLabel ?? (activeSessionState ? sessionOriginLabel(activeSessionState, sessions) : null)}
        />
      </Box>

      <StatusBar
        activeSession={activeSessionState}
        sessionCount={sessions.length}
      />
    </Box>
  );
}
