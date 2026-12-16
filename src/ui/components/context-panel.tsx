import React from "react";
import { Box, Text, useInput } from "ink";
import type { ContextNote, ContextUse, SessionContextView } from "../../memory/context-tracker.js";
import { contextCounts } from "../../memory/context-tracker.js";
import { LAYER_ORDER } from "../../memory/memory-prompt.js";
import { truncateToWidth } from "../../terminal/span-ansi.js";

const LAYER_LABELS: Record<ContextNote["layer"], string> = {
  repo: "repo",
  product: "product",
  team: "team",
  org: "org",
};

/** Rows of one list, used notes marked; layered narrowest first, stable within a layer. */
function sortLayered(notes: readonly ContextNote[]): ContextNote[] {
  return [...notes].sort((a, b) => LAYER_ORDER.indexOf(a.layer) - LAYER_ORDER.indexOf(b.layer));
}

function usageLabel(use: ContextUse | undefined): string {
  if (!use) return "";
  return use.how === "cited" ? "cited" : "found by search";
}

/** Indent of the second line of a row (under the title). */
const REASON_INDENT = 2 + 8 + 11;

/** One note row as plain text, at most `width` columns (exported for tests). */
export function contextRowText(note: ContextNote, use: ContextUse | undefined, width: number): string {
  const mark = use ? "●" : "○";
  const layer = LAYER_LABELS[note.layer].padEnd(8);
  const kind = (note.kind ?? "").padEnd(11);
  const priv = note.private ? "private · " : "";
  const tail = use ? `  (${usageLabel(use)})` : "";
  return truncateToWidth(`${mark} ${layer}${kind}${priv}${note.title}${tail}`, width);
}

/** The agent's reason for a citation, on the line under the note (exported for tests). */
export function contextReasonText(use: ContextUse | undefined, width: number): string | null {
  if (use?.how !== "cited" || !use.why) return null;
  return truncateToWidth(`${" ".repeat(REASON_INDENT)}“${use.why}”`, width);
}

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

/** The leading notes that fit in `rows` rows (a cited note with a reason takes two). */
function fitRows(notes: readonly ContextNote[], rows: number, reasonOf: (note: ContextNote) => string | null): ContextNote[] {
  const shown: ContextNote[] = [];
  let left = rows;
  for (const note of notes) {
    const need = reasonOf(note) ? 2 : 1;
    if (need > left) break;
    left -= need;
    shown.push(note);
  }
  return shown;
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
  const loaded = sortLayered(view?.loaded ?? []);
  const found = sortLayered(view?.found ?? []);
  const { loaded: nLoaded, used: nUsed } = contextCounts(view);
  // Header, blank, two section titles, blank, footer: what is left is for notes.
  const room = Math.max(1, maxRows - 10);
  const reasonOf = (note: ContextNote) => contextReasonText(view?.used[note.id], inner);
  const shownLoaded = fitRows(loaded, room, reasonOf);
  const usedRows = shownLoaded.reduce((n, note) => n + (reasonOf(note) ? 2 : 1), 0);
  const shownFound = fitRows(found, room - usedRows, reasonOf);
  const hidden = loaded.length + found.length - shownLoaded.length - shownFound.length;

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
