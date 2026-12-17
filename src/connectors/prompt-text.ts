// ---------------------------------------------------------------------------
// Text a connector (Slack) types into an agent's terminal. The sender is on
// the allowlist, but the text still must not act as key presses or terminal
// sequences: escape sequences are removed whole, then every other control
// character (see sanitizeTypedText). Pure.
// ---------------------------------------------------------------------------

import { sanitizeTypedText } from "../orchestrator/type-text.js";
import { stripEscapeSequences } from "../terminal/safe-text.js";

export function connectorPromptText(text: string): string {
  return sanitizeTypedText(stripEscapeSequences(text));
}
