import React from "react";
import { Text } from "ink";
import { contextCounts, type SessionContextView } from "../../memory/context-tracker.js";

/** "Context: N loaded · M used" for the session header. Plain text form for tests and narrow layouts. */
export function contextIndicatorText(view: SessionContextView | undefined): string | null {
  if (!view) return null;
  const { loaded, used } = contextCounts(view);
  return `Context: ${loaded} loaded · ${used} used`;
}

/** The header indicator; nothing for a session without team memory. */
export function ContextIndicator({ view }: { view: SessionContextView | undefined }): React.ReactElement | null {
  if (!view) return null;
  const { loaded, used } = contextCounts(view);
  return (
    <Text>
      <Text dimColor> Context: </Text>
      <Text color={loaded > 0 ? "cyan" : "gray"}>{loaded}</Text>
      <Text dimColor> loaded · </Text>
      <Text color={used > 0 ? "green" : "gray"}>{used}</Text>
      <Text dimColor> used</Text>
    </Text>
  );
}
