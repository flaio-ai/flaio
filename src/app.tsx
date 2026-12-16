import React, { useState, useCallback, useEffect } from "react";
import { Box, Text } from "ink";
import { Shell } from "./ui/layout/shell.js";
import { NewSessionDialog } from "./ui/components/new-session-dialog.js";
import { SettingsPanel } from "./ui/components/settings-panel.js";
import { HelpModal } from "./ui/components/help-modal.js";
import { ActiveContextPanel } from "./ui/components/active-context-panel.js";
import { useContextDetailOpen } from "./ui/hooks/use-session-context.js";
import { useAppStore } from "./ui/hooks/use-app-store.js";
import { useAppServices } from "./ui/hooks/use-app-services.js";
import { paneLayout } from "./ui/pane-layout.js";
import { AdoptAgentDialog } from "./ui/components/adopt-agent-dialog.js";
import { TeamView } from "./ui/components/team-view.js";
import { HandoffDialog } from "./handoff/handoff-dialog.js";
import type { DetectedAgent } from "./agents/agent-detector.js";
import { useTerminalSize } from "./ui/hooks/use-terminal-size.js";
import { useKeybindings } from "./ui/hooks/use-keybindings.js";
import { useRawInput } from "./ui/hooks/use-raw-input.js";
import { usePortalConnected } from "./ui/hooks/use-portal-connected.js";
import { appStore, getSessionInstance } from "./store/app-store.js";

export function App(): React.ReactElement {
  const [showNewSession, setShowNewSession] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [showAdoptDialog, setShowAdoptDialog] = useState(false);
  const [showTeam, setShowTeam] = useState(false);
  const [handoffSourceId, setHandoffSourceId] = useState<string | null>(null);
  const [sessionStartError, setSessionStartError] = useState<string | null>(null);
  const { columns, rows: rawRows } = useTerminalSize();
  // Reserve 1 row: Ink appends a trailing newline after the last line,
  // which scrolls the alt-screen buffer and pushes the first row off-screen.
  const rows = rawRows - 1;

  const errorMessage = useAppServices();

  const sessions = useAppStore((s) => s.sessions);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const sidebarVisible = useAppStore((s) => s.sidebarVisible);
  const detectedAgents = useAppStore((s) => s.detectedAgents);
  const switchSession = useAppStore((s) => s.switchSession);

  const activeInstance = activeSessionId
    ? getSessionInstance(activeSessionId)
    : null;

  const portalConnected = usePortalConnected(activeSessionId);
  const contextOpen = useContextDetailOpen() && activeSessionId !== null;

  const toggleHelp = useCallback(() => setShowHelp((v) => !v), []);
  const closeHandoff = useCallback(() => setHandoffSourceId(null), []);

  useKeybindings({
    onNewSession: useCallback(() => setShowNewSession(true), []),
    onCloseSession: useCallback(() => {
      const id = appStore.getState().activeSessionId;
      if (id) appStore.getState().closeSession(id);
    }, []),
    onToggleSettings: useCallback(() => setShowSettings((v) => !v), []),
    onToggleHelp: toggleHelp,
    onAdoptAgent: useCallback(() => setShowAdoptDialog(true), []),
    onHandoff: useCallback(() => setHandoffSourceId(appStore.getState().activeSessionId), []),
    onToggleTeam: useCallback(() => setShowTeam((v) => !v), []),
    plainKeysTaken: showTeam,
  });

  // Actual pane dimensions for the PTY/xterm, and the chrome before it
  const { width: paneWidth, rows: paneRows, left: paneLeft, top: paneTop } = paneLayout(columns, rows, sidebarVisible);

  useRawInput(
    activeInstance,
    !showNewSession && !showSettings && !showHelp && !showAdoptDialog && !handoffSourceId && !showTeam && !contextOpen,
    paneWidth,
    paneRows,
    paneLeft,
    paneTop,
  );

  useEffect(() => {
    if (paneWidth <= 0 || paneRows <= 0 || !activeSessionId) return;
    // Only resize the active session — the one the CLI user is looking at.
    // Non-active sessions with remote viewers keep the web's dimensions.
    const instance = getSessionInstance(activeSessionId);
    if (instance) {
      instance.resize(paneWidth, paneRows);
    }
  }, [paneWidth, paneRows, activeSessionId]);

  const handleNewSession = useCallback((driverName: string, cwd: string) => {
    setSessionStartError(null);
    const session = appStore.getState().createSession(driverName, cwd, paneWidth, paneRows);
    if (session) {
      session.start()
        .then(() => {
          setShowNewSession(false);
          setSessionStartError(null);
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          setSessionStartError(`Failed to start session: ${msg}`);
          // Clean up the failed session so it doesn't linger as a dead tab
          appStore.getState().closeSession(session.id);
        });
    } else {
      setSessionStartError("Failed to create session: driver not found");
    }
  }, [paneWidth, paneRows]);

  const handleCancelNewSession = useCallback(() => {
    setShowNewSession(false);
    setSessionStartError(null);
  }, []);

  const handleAdoptAgent = useCallback((agent: DetectedAgent) => {
    setShowAdoptDialog(false);
    appStore.getState().adoptAgent(agent, paneWidth, paneRows);
  }, [paneWidth, paneRows]);

  return (
    <Box flexDirection="column" width={columns} height={rows} overflow="hidden">
      {showHelp ? (
        <HelpModal onClose={() => setShowHelp(false)} />
      ) : contextOpen && activeSessionId !== null ? (
        <ActiveContextPanel sessionId={activeSessionId} columns={columns} rows={rows} />
      ) : showAdoptDialog ? (
        <AdoptAgentDialog
          agents={detectedAgents}
          onAdopt={handleAdoptAgent}
          onCancel={() => setShowAdoptDialog(false)}
        />
      ) : showTeam ? (
        <TeamView
          columns={columns}
          rows={rows}
          onClose={() => setShowTeam(false)}
          onOpenLocal={(sessionId) => {
            switchSession(sessionId);
            setShowTeam(false);
          }}
        />
      ) : handoffSourceId ? (
        <Box flexDirection="column" alignItems="center" justifyContent="center" width={columns} height={rows}>
          <HandoffDialog sourceSessionId={handoffSourceId} onClose={closeHandoff} />
        </Box>
      ) : showNewSession ? (
        <Box
          flexDirection="column"
          alignItems="center"
          justifyContent="center"
          width={columns}
          height={rows}
        >
          <NewSessionDialog
            onSubmit={handleNewSession}
            onCancel={handleCancelNewSession}
          />
          {sessionStartError && (
            <Box marginTop={1}>
              <Text color="red">{sessionStartError}</Text>
            </Box>
          )}
        </Box>
      ) : showSettings ? (
        <Box
          flexDirection="column"
          alignItems="center"
          justifyContent="center"
          width={columns}
          height={rows}
        >
          <SettingsPanel onClose={() => setShowSettings(false)} />
        </Box>
      ) : (
        <>
        {errorMessage && (
          <Box paddingX={1} height={1}>
            <Text color="red">{errorMessage}</Text>
          </Box>
        )}
        <Shell
          sessions={sessions}
          activeSessionId={activeSessionId}
          activeInstance={activeInstance}
          sidebarVisible={sidebarVisible}
          columns={columns}
          rows={rows}
          detectedAgents={detectedAgents}
          portalConnected={portalConnected}
        />
        </>
      )}
    </Box>
  );
}
