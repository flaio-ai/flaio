import { START_SESSION_PROMPT_MAX } from "../contracts/mcp-tools.js";
import { OrchestratorRefusal } from "./refusal.js";
import { sanitizeTypedText } from "./type-text.js";

/** The orchestrator's text for a session it starts, without control characters; refused when too long or empty. */
export function cleanPrompt(prompt: string): string {
  if (prompt.length > START_SESSION_PROMPT_MAX) {
    throw new OrchestratorRefusal(`the prompt is longer than ${START_SESSION_PROMPT_MAX} characters`);
  }
  const clean = sanitizeTypedText(prompt).trim();
  if (!clean) throw new OrchestratorRefusal("the prompt is empty");
  return clean;
}

/** A prompt that becomes a command-line argument of the agent CLI: it must not read as a flag. */
export function cleanPromptArgument(prompt: string): string {
  const clean = cleanPrompt(prompt);
  if (clean.startsWith("-")) throw new OrchestratorRefusal('the prompt must not start with "-"');
  return clean;
}
