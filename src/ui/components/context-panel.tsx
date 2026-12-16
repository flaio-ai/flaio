import React from "react";
import { Box, Text, useInput } from "ink";
import type { ContextNote, ContextUse, SessionContextView } from "../../memory/context-tracker.js";
import { contextPanelLayout, contextReasonText, contextRowText } from "../context-panel-model.js";

function NoteRow({ note, use, width }: { note: ContextNote; use: ContextUse | undefined; width: number }): React.ReactElement {
  const reason = contextReasonText(use, width);
  return (
    <>
      <Text color={use ? (use.how === "cited" ? "green" : "cyan") : undefined} dimColor={!use} wrap="truncate-end">
        {contextRowText(note, use, width)}
      </Text>
      {reason && (
        <Text dimColor wrap="truncate-end">
          {reason}
        </Text>
      )}
    </>
  );
}

interface ContextPanelProps {
  view: SessionContextView | undefined;
  sessionName: string;
  width: number;
  maxRows: number;
  onClose: () => void;
}

/** Alt+K: the notes the active session loaded and used. */
export function ContextPanel({ view, sessionName, width, maxRows, onClose }: ContextPanelProps): React.ReactElement {
  // Alt+K closes it too (the global keybinding toggles it).
  useInput((_input, key) => {
    if (key.escape) onClose();
  });
  const inner = Math.max(20, width - 6);
  const { loaded: shownLoaded, found: shownFound, hidden, counts } = contextPanelLayout(view, inner, maxRows);
  const { loaded: nLoaded, used: nUsed } = counts;

  return (
    <Box flexDirection="column" alignItems="center" justifyContent="center" width="100%" height="100%">
      <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={2} paddingY={1} width={width}>
        <Box justifyContent="space-between">
          <Text bold color="cyan" wrap="truncate-end">
            Session context · {sessionName}
          </Text>
          <Text>
            <Text color="cyan">{nLoaded}</Text>
            <Text dimColor> loaded · </Text>
            <Text color="green">{nUsed}</Text>
            <Text dimColor> used</Text>
          </Text>
        </Box>
        {!view ? (
          <Box marginTop={1}>
            <Text dimColor>Team memory is not connected to this session (log in to Flaio, or the agent takes neither tools nor a prompt).</Text>
          </Box>
        ) : (
          <>
            <Box marginTop={1}>
              <Text bold>Loaded</Text>
              <Text dimColor>  narrowest first: repo → product → team → org</Text>
            </Box>
            {shownLoaded.length === 0 ? (
              <Text dimColor>No team notes loaded yet. The agent can still search them.</Text>
            ) : (
              shownLoaded.map((note) => <NoteRow key={note.id} note={note} use={view.used[note.id]} width={inner} />)
            )}
            {shownFound.length > 0 && (
              <>
                <Box marginTop={1}>
                  <Text bold>Found by search</Text>
                </Box>
                {shownFound.map((note) => (
                  <NoteRow key={note.id} note={note} use={view.used[note.id]} width={inner} />
                ))}
              </>
            )}
            {hidden > 0 && <Text dimColor>{hidden} more not shown</Text>}
          </>
        )}
        <Box marginTop={1}>
          <Text dimColor>● used (green: cited, cyan: found by search)  ○ loaded only   Esc close</Text>
        </Box>
      </Box>
    </Box>
  );
}
