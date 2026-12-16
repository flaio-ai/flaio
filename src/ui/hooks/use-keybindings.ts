import { useInput, useApp } from "ink";
import { appStore } from "../../store/app-store.js";
import { orchestratorStore } from "../../orchestrator/orchestrator-store.js";
import { relayStore } from "../../relay/relay-store.js";
import { signInAgain } from "../../store/connector-store.js";
import { contextTracker } from "../../memory/context-tracker.js";

// macOS Option key sends Unicode chars instead of ESC prefix (US English layout)
// Option+1 through Option+9:
const MAC_OPT_DIGIT: Record<string, number> = {
  "¡": 1, "™": 2, "£": 3, "¢": 4, "∞": 5, "§": 6, "¶": 7, "•": 8, "ª": 9,
};

interface KeybindingActions {
  onNewSession: () => void;
  onCloseSession: () => void;
  onToggleSettings: () => void;
  onToggleHelp: () => void;
  onAdoptAgent: () => void;
  onHandoff?: () => void;
  /** Alt+T: the Team view (needs you, everyone's live sessions). */
  onToggleTeam?: () => void;
  /** A view that reads plain keys (the Team view) is open: "?" is not help then. */
  plainKeysTaken?: boolean;
}

export function useKeybindings(actions: KeybindingActions): void {
  const { exit } = useApp();

  useInput((input, key) => {
    const store = appStore.getState();

    // Ctrl+Q: Quit app
    if (key.ctrl && input === "q") {
      // Close all sessions before exiting
      for (const s of store.sessions) {
        store.closeSession(s.id);
      }
      exit();
      return;
    }

    // Ctrl+C: Quit if no sessions, otherwise forward to PTY
    if (key.ctrl && input === "c") {
      if (store.sessions.length === 0) {
        exit();
        return;
      }
      // Otherwise let it pass through to the PTY via use-raw-input
      return;
    }

    // Ctrl+L, only while the sign-in has expired: sign in again (browser).
    // Otherwise Ctrl+L belongs to the agent (clear screen).
    if (key.ctrl && input === "l" && relayStore.getState().needsLogin) {
      void signInAgain();
      return;
    }

    // Ctrl+S: Toggle settings panel
    if (key.ctrl && input === "s") {
      actions.onToggleSettings();
      return;
    }

    // Ctrl+T: New session
    if (key.ctrl && input === "t") {
      actions.onNewSession();
      return;
    }

    // Ctrl+W: Close active session
    if (key.ctrl && input === "w") {
      actions.onCloseSession();
      return;
    }

    // Ctrl+N or Ctrl+Down: Next session
    if (key.ctrl && (input === "n" || key.downArrow)) {
      store.nextSession();
      return;
    }

    // Ctrl+P or Ctrl+Up: Previous session
    if (key.ctrl && (input === "p" || key.upArrow)) {
      store.prevSession();
      return;
    }

    // Ctrl+B: Toggle sidebar
    if (key.ctrl && input === "b") {
      store.toggleSidebar();
      return;
    }

    // Ctrl+G or ? (when no session): Toggle help
    if ((key.ctrl && input === "g") || (input === "?" && !store.activeSessionId && !actions.plainKeysTaken)) {
      actions.onToggleHelp();
      return;
    }

    // Alt+A: Adopt standalone agent (ESC prefix or macOS Option+A = å)
    if ((key.meta && input === "a") || input === "å") {
      actions.onAdoptAgent();
      return;
    }

    // Alt+H: Hand off the active session to another agent (ESC prefix or macOS Option+H = ˙)
    if ((key.meta && input === "h") || input === "˙") {
      actions.onHandoff?.();
      return;
    }

    // Alt+T: Team view (ESC prefix or macOS Option+T = †)
    if ((key.meta && input === "t") || input === "†") {
      actions.onToggleTeam?.();
      return;
    }

    // Alt+L: Toggle the orchestrator activity feed (ESC prefix or macOS Option+L = ¬)
    if ((key.meta && input === "l") || input === "¬") {
      orchestratorStore.getState().toggleFeed();
      return;
    }

    // Alt+K: the active session's team memory context (ESC prefix or macOS Option+K = ˚)
    if (((key.meta && input === "k") || input === "˚") && store.activeSessionId) {
      contextTracker.getState().toggleDetail();
      return;
    }

    // Alt+1-9: Jump to tab N (ESC prefix)
    if (key.meta && input >= "1" && input <= "9") {
      const index = parseInt(input) - 1;
      const sessions = store.sessions;
      if (index < sessions.length) {
        const session = sessions[index];
        if (session) store.switchSession(session.id);
      }
      return;
    }

    // macOS Option+1-9: Jump to tab N (Unicode chars, US English layout)
    const macDigit = MAC_OPT_DIGIT[input];
    if (macDigit !== undefined) {
      const index = macDigit - 1;
      const sessions = store.sessions;
      if (index < sessions.length) {
        const session = sessions[index];
        if (session) store.switchSession(session.id);
      }
      return;
    }
  });
}
