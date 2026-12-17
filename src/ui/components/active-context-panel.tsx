import React from "react";
import { useSessionDisplayName } from "../hooks/use-app-store.js";
import { useCloseContextDetail, useSessionContext } from "../hooks/use-session-context.js";
import { ContextPanel } from "./context-panel.js";

interface ActiveContextPanelProps {
  sessionId: string;
  columns: number;
  rows: number;
}

/** Alt+K over the whole screen: the context panel of the active session. */
export function ActiveContextPanel({ sessionId, columns, rows }: ActiveContextPanelProps): React.ReactElement {
  const view = useSessionContext(sessionId);
  const sessionName = useSessionDisplayName(sessionId);
  const closeDetail = useCloseContextDetail();
  return <ContextPanel view={view} sessionName={sessionName} width={Math.min(100, columns - 4)} maxRows={rows} onClose={closeDetail} />;
}
