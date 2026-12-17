// ---------------------------------------------------------------------------
// Teammates' text as the TUI stores it: every string a teammate (or their
// agent) wrote loses escape sequences and control characters before it
// reaches a store, so no view can draw it raw (see terminal/safe-text.ts).
// Pure; applied where relay data enters the TUI.
// ---------------------------------------------------------------------------

import type { ObservedTranscriptEvent, OrchestratorPlan, SessionAttention } from "../../contracts/live-sessions.js";
import { sanitizeDisplayBlock, sanitizeDisplayText } from "../../terminal/safe-text.js";

/** One-line display text, trimmed; null when nothing is left. */
export function displayText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const clean = sanitizeDisplayText(value).trim();
  return clean === "" ? null : clean;
}

export function displayAttention(item: SessionAttention): SessionAttention {
  return {
    ...item,
    text: sanitizeDisplayBlock(item.text),
    ...(item.options ? { options: item.options.map(sanitizeDisplayText) } : {}),
    ...(item.toolName !== undefined ? { toolName: sanitizeDisplayText(item.toolName) } : {}),
  };
}

export function displayPlan(plan: OrchestratorPlan | null): OrchestratorPlan | null {
  if (!plan) return null;
  return { ...plan, steps: plan.steps.map((step) => ({ ...step, title: sanitizeDisplayText(step.title) })) };
}

export function displayTranscriptEvent(event: ObservedTranscriptEvent): ObservedTranscriptEvent {
  return {
    ...event,
    text: sanitizeDisplayBlock(event.text),
    ...(event.toolName !== undefined ? { toolName: sanitizeDisplayText(event.toolName) } : {}),
  };
}
