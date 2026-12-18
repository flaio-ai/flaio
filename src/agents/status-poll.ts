// ---------------------------------------------------------------------------
// PTY status polling: when a poll of the screen may change a session's status
// ---------------------------------------------------------------------------

import type { AgentStatus } from "./drivers/base-driver.js";
import type { DetailedStatus } from "./sideband/status-resolver.js";

/** How often the PTY output is checked for a status change. */
export const STATUS_POLL_INTERVAL_MS = 500;

/**
 * How long after a hook event the poll leaves the status alone. Hooks report
 * every move into "running" themselves; the poll only catches a turn that
 * ended without a Stop hook (an interrupt), which the screen shows only after
 * the driver's idle threshold anyway.
 */
export const HOOK_TRUST_MS = 2_000;

/** A permission prompt sits still on screen: keep the hook's word for longer. */
export const PERMISSION_HOOK_TRUST_MS = 10_000;

/** Without hooks: how long "waiting_input" holds before output may flip it back to "running". */
export const WAITING_TO_RUNNING_HOLD_MS = 2_000;

export interface StatusPollInput {
  current: AgentStatus;
  detected: AgentStatus;
  /** Hook events have been seen for this session. */
  sidebandActive: boolean;
  msSinceHook: number;
  msSinceStatusChange: number;
}

function hookTrustMs(current: AgentStatus): number {
  return current === "waiting_permission" ? PERMISSION_HOOK_TRUST_MS : HOOK_TRUST_MS;
}

function isSettled(current: AgentStatus): boolean {
  return current === "exited" || current === "idle";
}

function hooksStillOwnStatus(input: StatusPollInput): boolean {
  if (!input.sidebandActive) return false;
  if (input.msSinceHook < hookTrustMs(input.current)) return true;
  // UserPromptSubmit / PreToolUse report work starting; the screen only adds flicker.
  return input.detected === "running" && input.current !== "waiting_permission";
}

function isTooSoonToResumeRunning(input: StatusPollInput): boolean {
  return (
    input.current === "waiting_input" &&
    input.detected === "running" &&
    input.msSinceStatusChange < WAITING_TO_RUNNING_HOLD_MS
  );
}

/**
 * The status a PTY poll should move the session to, or null to leave it.
 * Null when nothing changed, so the poll never overwrites the detail
 * (tool, thinking, writing) that a hook reported for the same status.
 */
export function polledStatusChange(input: StatusPollInput): AgentStatus | null {
  if (isSettled(input.current)) return null;
  if (input.detected === input.current) return null;
  if (hooksStillOwnStatus(input)) return null;
  if (isTooSoonToResumeRunning(input)) return null;
  return input.detected;
}

/** Map a basic AgentStatus to a DetailedStatus for the PTY polling fallback. */
export function statusToDetailed(status: AgentStatus): DetailedStatus {
  switch (status) {
    case "running": return { state: "running", detail: "general" };
    case "waiting_input": return { state: "waiting_input", detail: "prompt" };
    case "waiting_permission": return { state: "waiting_permission", detail: "tool_approval" };
    case "starting": return { state: "starting" };
    case "exited": return { state: "exited" };
    case "idle": return { state: "idle" };
  }
}
