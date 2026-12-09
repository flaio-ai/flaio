import React, { useState, useEffect } from "react";
import { Box, Text } from "ink";
import type { ScreenContent, SpanLine, Span } from "../../terminal/screen-buffer.js";
import type { AgentSession } from "../../agents/agent-session.js";
import type { SessionState } from "../../store/app-store.js";
import { useSpinner } from "../hooks/use-spinner.js";

interface TerminalViewProps {
  session: AgentSession | null;
  sessionState?: SessionState;
  width: number;
  height: number;
}

// Default terminal colors for inverse rendering — when inverse is set
// but fg/bg are undefined, we need real values so the swap is visible
const DEFAULT_FG = "white";
const DEFAULT_BG = "black";

function renderSpan(span: Span, key: number): React.ReactElement | null {
  if (span.text === "") return null;

  let fg = span.fg;
  let bg = span.bg;

  if (span.inverse) {
    // Swap fg/bg, substituting defaults so the inverse is actually visible
    const realFg = fg ?? DEFAULT_FG;
    const realBg = bg ?? DEFAULT_BG;
    fg = realBg;
    bg = realFg;
  }

  return (
    <Text
      key={key}
      color={fg}
      backgroundColor={bg}
      bold={span.bold}
      italic={span.italic}
      underline={span.underline}
      dimColor={span.dim}
      strikethrough={span.strikethrough}
    >
      {span.text}
    </Text>
  );
}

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

const TerminalLine = React.memo(
  function TerminalLine({ line }: { line: SpanLine }): React.ReactElement {
    return (
      <Box flexDirection="row" height={1}>
        {line.length === 0 ? (
          <Text> </Text>
        ) : (
          line.map((span, i) => renderSpan(span, i))
        )}
      </Box>
    );
  },
  (prev, next) => linesEqual(prev.line, next.line),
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

export function TerminalView({
  session,
  sessionState,
  width,
  height,
}: TerminalViewProps): React.ReactElement {
  const [content, setContent] = useState<ScreenContent>([]);

  useEffect(() => {
    if (!session) return;

    const onContent = (newContent: ScreenContent) => {
      setContent(newContent);
    };

    session.on("content", onContent);
    setContent(session.getContent());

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
        <TerminalLine key={i} line={line} />
      ))}
    </Box>
  );
}
