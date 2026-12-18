import { useEffect, useRef } from "react";
import { relayStore } from "../../relay/relay-store.js";
import { useStdin } from "ink";
import type { AgentSession } from "../../agents/agent-session.js";
import { parseSgrMouse, routeScrollKey, routeWheel } from "../../terminal/mouse-routing.js";
import { SelectionGesture } from "../../terminal/selection.js";
import { copyToClipboard } from "../../terminal/clipboard.js";
import { toLegacyKeys } from "../../terminal/kitty-keys.js";
import { showNotice } from "../../store/notice-store.js";

const SCROLL_LINES = 3;

// DECSET 1004: terminal focus reporting
const FOCUS_ENABLE = "\x1b[?1004h";
const FOCUS_DISABLE = "\x1b[?1004l";
const FOCUS_IN = "\x1b[I";
const FOCUS_OUT = "\x1b[O";

// macOS Option key produces Unicode chars instead of ESC prefix (US English layout)
const MAC_OPT_INTERCEPT = new Set(["¡", "™", "£", "¢", "∞", "§", "¶", "•", "ª", "å", "˙", "¬"]);

/**
 * Forward raw stdin bytes to the active agent's PTY.
 * Intercepts global shortcuts, scroll (mouse wheel + keyboard), and mouse events.
 * Scroll goes to xterm's scrollback, or to the agent itself when it runs on the
 * alternate screen or handles the mouse (see mouse-routing.ts). Dragging with
 * the left button selects text in the agent pane and copies it (selection.ts).
 *
 * `paneLeft` / `paneTop` are the columns and rows of chrome before the pane,
 * used to translate mouse coordinates into the agent's own screen.
 */
export function useRawInput(
  activeSession: AgentSession | null,
  enabled: boolean = true,
  paneCols?: number,
  paneRows?: number,
  paneLeft: number = 0,
  paneTop: number = 0,
): void {
  const { stdin, setRawMode } = useStdin();

  const sessionRef = useRef(activeSession);
  sessionRef.current = activeSession;

  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const paneDimsRef = useRef({ cols: paneCols ?? 0, rows: paneRows ?? 0, left: paneLeft, top: paneTop });
  paneDimsRef.current = { cols: paneCols ?? 0, rows: paneRows ?? 0, left: paneLeft, top: paneTop };

  const lastResizeRef = useRef(0);

  useEffect(() => {
    if (!stdin) return;

    setRawMode(true);

    // Enable terminal focus reporting (DECSET 1004).
    // Supported by iTerm2, kitty, WezTerm, Alacritty, Windows Terminal, etc.
    process.stdout.write(FOCUS_ENABLE);

    // Debounced resize to CLI pane dimensions — called on any user
    // interaction (keystrokes, scroll, focus) so the PTY re-syncs after
    // a remote viewer may have changed it. No-op when dims already match.
    const syncDims = (session: AgentSession) => {
      const { cols, rows } = paneDimsRef.current;
      if (cols <= 0 || rows <= 0) return;
      const now = Date.now();
      if (now - lastResizeRef.current > 500) {
        lastResizeRef.current = now;
        session.resize(cols, rows);
      }
    };

    const selectionGesture = new SelectionGesture((text) => {
      copyToClipboard(text);
      const lines = text.split("\n").length;
      showNotice(lines > 1 ? `Copied ${lines} lines` : `Copied ${text.length} characters`);
    });

    const onData = (data: Buffer | string) => {
      if (!enabledRef.current) {
        selectionGesture.cancel();
        return;
      }
      // Ink 6 sets stdin.setEncoding('utf8'), so data arrives as a string.
      // Support both for safety. Kitty keys become the bytes the agents expect.
      const str = toLegacyKeys(typeof data === "string" ? data : data.toString());
      if (str === "") return;
      const charCode = str.charCodeAt(0);
      const session = sessionRef.current;

      // Terminal focus events (DECSET 1004)
      if (str === FOCUS_IN) {
        if (session) {
          // Immediate resize on focus — skip debounce
          const { cols, rows } = paneDimsRef.current;
          if (cols > 0 && rows > 0) {
            lastResizeRef.current = Date.now();
            session.resize(cols, rows);
          }
        }
        return;
      }
      if (str === FOCUS_OUT) return;

      // SGR mouse events: ESC[< prefix. The left button selects text in the
      // pane, the wheel scrolls; nothing else reaches the PTY.
      if (str.includes("\x1B[<")) {
        for (const event of parseSgrMouse(str)) {
          if (selectionGesture.handle(event, paneDimsRef.current, session)) continue;
          if (session) {
            const action = routeWheel(event, session.getTerminalModes(), paneDimsRef.current, SCROLL_LINES);
            if (!action) continue;
            syncDims(session);
            if (action.type === "scrollback") session.scroll(action.lines);
            else session.write(action.data);
          }
        }
        return;
      }

      // Single-character control keys
      if (str.length === 1) {
        // Skip global shortcuts — handled by useKeybindings/useInput
        if (
          charCode === 0x14 || // Ctrl+T
          charCode === 0x17 || // Ctrl+W
          charCode === 0x0e || // Ctrl+N
          charCode === 0x10 || // Ctrl+P
          charCode === 0x02 || // Ctrl+B
          charCode === 0x11 || // Ctrl+Q
          charCode === 0x13 || // Ctrl+S
          charCode === 0x07    // Ctrl+G (help)
        ) {
          return;
        }

        // Ctrl+L signs in again while the sign-in has expired (useKeybindings);
        // at any other time it goes to the agent.
        if (charCode === 0x0c && relayStore.getState().needsLogin) return;

        // Ctrl+U and Ctrl+D are not scroll keys here: they belong to the
        // agent's prompt (delete to line start / delete forward). Cmd+Backspace
        // arrives as Ctrl+U too (from the terminal, or from toLegacyKeys).
      }

      // Alt shortcuts — handled by useKeybindings, must intercept before PTY
      // ESC prefix form (terminal configured with Option=Esc)
      if (str.length === 2 && str.charCodeAt(0) === 0x1b) {
        const second = str.charCodeAt(1);
        if (second >= 0x31 && second <= 0x39) return; // Alt+1-9
        if (second === 0x61) return; // Alt+A (adopt)
        if (second === 0x68) return; // Alt+H (handoff)
        if (second === 0x6c) return; // Alt+L (orchestrator activity feed)
      }
      // macOS Option key Unicode chars (US English layout)
      if (MAC_OPT_INTERCEPT.has(str)) return;

      if (!session) return;

      // Multi-byte escape sequences (non-mouse)
      if (str.startsWith("\x1B") && routeScrollKey(session.getTerminalModes()) === "scrollback") {
        // PageUp: ESC[5~ , Shift+Up: ESC[1;2A
        if (str === "\x1B[5~" || str === "\x1B[1;2A") {
          syncDims(session);
          session.scroll(-SCROLL_LINES);
          return;
        }
        // PageDown: ESC[6~ , Shift+Down: ESC[1;2B
        if (str === "\x1B[6~" || str === "\x1B[1;2B") {
          syncDims(session);
          session.scroll(SCROLL_LINES);
          return;
        }
      }

      syncDims(session);

      // Any keypress drops the selection and scrolls back to the bottom
      // (like a real terminal)
      session.clearSelection();
      session.scrollToBottom();
      session.write(str);
    };

    stdin.on("data", onData);

    return () => {
      process.stdout.write(FOCUS_DISABLE);
      stdin.off("data", onData);
    };
  }, [stdin, setRawMode]);
}
