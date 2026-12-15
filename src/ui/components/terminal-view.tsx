import React, { useState, useEffect } from "react";
import { Box, Text, Transform } from "ink";
import type { ScreenContent, SpanLine } from "../../terminal/screen-buffer.js";
import { spanLineToAnsi } from "../../terminal/span-ansi.js";
import type { AgentSession, CursorState } from "../../agents/agent-session.js";
import type { SessionState } from "../../store/app-store.js";
import type { RowSelection } from "../../terminal/selection.js";
import { useSpinner } from "../hooks/use-spinner.js";

interface TerminalViewProps {
  session: AgentSession | null;
  sessionState?: SessionState;
  width: number;
  height: number;
}

// Ink measures every <Text> node's content and caches the result in a
// module-level Map it never evicts, so rendering terminal output as <Text>
// children leaks one entry per distinct string ever shown. Each row therefore
// renders this one constant string, and <Transform> swaps in the real,
// ANSI-styled content after layout — which never reaches that cache.
const ROW_PLACEHOLDER = " ";

/**
 * The screen buffer builds fresh span arrays on every flush, so compare rows by
 * value — otherwise every row would re-render on every frame.
 */
function linesEqual(a: SpanLine, b: SpanLine): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (!x || !y) return false;
    if (
      x.text !== y.text ||
      x.fg !== y.fg ||
      x.bg !== y.bg ||
      x.bold !== y.bold ||
      x.italic !== y.italic ||
      x.underline !== y.underline ||
      x.dim !== y.dim ||
      x.inverse !== y.inverse ||
      x.strikethrough !== y.strikethrough
    ) {
      return false;
    }
  }
  return true;
}

interface TerminalLineProps {
  line: SpanLine;
  width: number;
  /** Column to draw the cursor in; set only on the row the cursor is on. */
  cursorX: number | undefined;
  /** Selected columns `[selStart, selEnd)` of this row; both undefined when none. */
  selStart: number | undefined;
  selEnd: number | undefined;
}

const TerminalLine = React.memo(
  function TerminalLine({ line, width, cursorX, selStart, selEnd }: TerminalLineProps): React.ReactElement {
    // The cursor is drawn inside the row's ANSI string: the agent's real
    // cursor cannot show, because the hardware cursor stays hidden.
    const ansi = spanLineToAnsi(
      line,
      width,
      cursorX,
      selStart !== undefined && selEnd !== undefined ? [selStart, selEnd] : undefined,
    );
    return (
      <Box flexDirection="row" height={1}>
        <Transform transform={() => ansi}>{ROW_PLACEHOLDER}</Transform>
      </Box>
    );
  },
  (prev, next) =>
    prev.width === next.width &&
    prev.cursorX === next.cursorX &&
    prev.selStart === next.selStart &&
    prev.selEnd === next.selEnd &&
    linesEqual(prev.line, next.line),
);

/** Spinner overlay shown while a session is booting up. */
function StartingOverlay({
  width,
  height,
}: {
  width: number;
  height: number;
}): React.ReactElement {
  const frame = useSpinner();
  return (
    <Box
      flexDirection="column"
      alignItems="center"
      justifyContent="center"
      width={width}
      height={height}
    >
      <Text color="yellow">
        {frame} Starting session…
      </Text>
    </Box>
  );
}

interface ScreenState {
  content: ScreenContent;
  cursor: CursorState;
  /** Selected columns per row, or null when nothing is selected. */
  selection: (RowSelection | undefined)[] | null;
}

const EMPTY_SCREEN: ScreenState = {
  content: [],
  cursor: { x: 0, y: 0, visible: false },
  selection: null,
};

export function TerminalView({
  session,
  sessionState,
  width,
  height,
}: TerminalViewProps): React.ReactElement {
  const [screen, setScreen] = useState<ScreenState>(EMPTY_SCREEN);
  const { content, cursor, selection } = screen;

  useEffect(() => {
    if (!session) return;

    const onContent = (newContent: ScreenContent, newCursor: CursorState) => {
      setScreen({ content: newContent, cursor: newCursor, selection: session.getSelectionRows() });
    };

    session.on("content", onContent);
    setScreen({
      content: session.getContent(),
      cursor: session.getCursorState(),
      selection: session.getSelectionRows(),
    });

    return () => {
      session.off("content", onContent);
    };
  }, [session]);

  if (!session) {
    return (
      <Box
        flexDirection="column"
        alignItems="center"
        justifyContent="center"
        width={width}
        height={height}
      >
        <Text dimColor>No active session</Text>
        <Text dimColor>Press Ctrl+T to create a new session</Text>
      </Box>
    );
  }

  if (sessionState?.status === "starting" && content.length === 0) {
    return <StartingOverlay width={width} height={height} />;
  }

  // Check if this session is non-interactive (print mode)
  const isNonInteractive = sessionState?.interactive === false;

  // Draw the agent's cursor only while it is live and wants one shown
  // (cursor.visible is already false when hidden or scrolled back).
  const showCursor =
    cursor.visible && !isNonInteractive && sessionState?.status !== "exited";

  // Take exactly `height` lines — xterm viewport handles scrollback
  const visibleLines = content.slice(0, height);

  // Pad to fill pane exactly
  const paddedLines: SpanLine[] = [...visibleLines];
  while (paddedLines.length < height) {
    paddedLines.push([]);
  }

  return (
    <Box flexDirection="column" width={width} height={height}>
      {isNonInteractive && (
        <Box
          flexDirection="column"
          alignItems="center"
          justifyContent="center"
          width={width}
          height={height}
          position="absolute"
        >
          <Box
            flexDirection="column"
            alignItems="center"
            borderStyle="round"
            borderColor="#7c3aed"
            paddingX={3}
            paddingY={1}
          >
            <Text color="#7c3aed" bold>
              ◈ Non-Interactive Session
            </Text>
            <Text dimColor> </Text>
            <Text dimColor>This session is running in print mode.</Text>
            {sessionState?.command && (
              <Text dimColor>{sessionState.command}</Text>
            )}
          </Box>
        </Box>
      )}
      {paddedLines.map((line, i) => (
        // Key by row index so a changed line updates in place. Keying by
        // content remounted the whole row (and its Yoga nodes) on every change.
        <TerminalLine
          key={i}
          line={line}
          width={width}
          cursorX={showCursor && cursor.y === i ? cursor.x : undefined}
          selStart={selection?.[i]?.[0]}
          selEnd={selection?.[i]?.[1]}
        />
      ))}
    </Box>
  );
}
