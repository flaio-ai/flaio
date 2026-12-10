// ---------------------------------------------------------------------------
// Connects the modules that end a session on purpose to the session summary
// (./session-summary.ts), so the summary says why the session ended instead
// of `stopped`. Called once when the Flaio CLI starts.
//
// Job runners mark their own sessions through JobRunnerDeps.markSessionOutcome
// (relay-client.ts); this file covers modules outside src/relay.
// ---------------------------------------------------------------------------

import { onSessionHandedOff } from "../handoff/handoff.js";
import { markSessionOutcome } from "./session-summary.js";

/**
 * A source session that a handoff stops reports `handed_off`. The handoff
 * announces it just before closing the session, which is when the summary is
 * built. Returns a function that undoes the wiring.
 */
export function wireSessionOutcomes(): () => void {
  return onSessionHandedOff((record) => markSessionOutcome(record.sourceSessionId, "handed_off"));
}
