// ---------------------------------------------------------------------------
// A ticket assigned from the board to this machine's orchestrator: the wire
// parts of the platform's contract (@flaio/shared orchestrator-handoff.ts).
//
// The server calls this a "handoff", so the wire names do too. It is not the
// CLI's own handoff (./handoff.ts, handoff_session), which moves a running
// session to another agent.
// ---------------------------------------------------------------------------

/** Reported with cli_runner_register: this CLI can hold a ticket for its orchestrator. */
export const ORCHESTRATOR_HANDOFF_CAPABILITY = "orchestrator_handoff";

/** What a machine adds to its registration. A cloud runner reports neither. */
export interface RunnerOrchestratorReport {
  capabilities?: string[];
  orchestrator?: { running: boolean };
}

/** `relay_run_job.handoff`: this plan job is a ticket assigned to the machine's orchestrator. It carries no ticket text. */
export interface RunJobHandoff {
  to: "orchestrator";
  workItemId: string | null;
  /** Whether a session started to implement runs in the ticket's own worktree (`ticket.useWorktree` is the plan job's). */
  useWorktreeToImplement: boolean;
  /** epoch ms the relay dispatched it. */
  sentAt: number;
  /** Measured by the relay, for the orchestrator's choice between plan and implement. */
  descriptionChars: number;
  hasAcceptanceCriteria: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The block of a job, or null when it is absent or malformed: the job then runs like any other. */
export function runJobHandoffFrom(value: unknown): RunJobHandoff | null {
  if (!isRecord(value) || value.to !== "orchestrator") return null;
  if (typeof value.useWorktreeToImplement !== "boolean" || typeof value.sentAt !== "number") return null;
  return {
    to: "orchestrator",
    workItemId: typeof value.workItemId === "string" ? value.workItemId : null,
    useWorktreeToImplement: value.useWorktreeToImplement,
    sentAt: value.sentAt,
    descriptionChars:
      typeof value.descriptionChars === "number" && value.descriptionChars > 0 ? Math.floor(value.descriptionChars) : 0,
    hasAcceptanceCriteria: value.hasAcceptanceCriteria === true,
  };
}

export const BOARD_TICKET_MODES = ["plan", "implement"] as const;
/** What the orchestrator asks of the session it starts: a plan a person approves first, or the change itself. */
export type BoardTicketMode = (typeof BOARD_TICKET_MODES)[number];

export const BOARD_TICKET_DECLINE_REASONS = [
  "orchestrator_off",
  "orchestrator_busy",
  "orchestrator_timeout",
  "session_exists",
] as const;
export type BoardTicketDeclineReason = (typeof BOARD_TICKET_DECLINE_REASONS)[number];

/**
 * `cli_job_claimed.handoff`: what became of the block.
 * accepted: held for the orchestrator, no session yet.
 * started: the orchestrator started the ticket's session.
 * declined: the job runs as the plan session it is.
 */
export type JobHandoffReport =
  | { outcome: "accepted" }
  | { outcome: "started"; mode: BoardTicketMode }
  | { outcome: "declined"; reason: BoardTicketDeclineReason };

/** How long a ticket is held before Flaio starts its plan session itself. */
export const BOARD_TICKET_PICKUP_TIMEOUT_MS = 15 * 60 * 1000;

/** Events about assigned tickets. The user asked for them, so they wake the orchestrator whatever `orchestrator.wakeOn` lists. */
export const BOARD_TICKET_EVENT_KINDS = ["work_item_assigned", "work_item_withdrawn", "work_item_phase_started"] as const;
export type BoardTicketEventKind = (typeof BOARD_TICKET_EVENT_KINDS)[number];

export const isBoardTicketEventKind = (kind: string): kind is BoardTicketEventKind =>
  (BOARD_TICKET_EVENT_KINDS as readonly string[]).includes(kind);
