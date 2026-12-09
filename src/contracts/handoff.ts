// ---------------------------------------------------------------------------
// Handoff contract
//
// The note that carries a task from one agent session to another. Built by
// src/handoff (stream F) and used by both entry points: the TUI handoff action
// and the handoff_session MCP tool (./mcp-tools.ts). CLI only: the platform
// sees a handoff as a session summary with outcome "handed_off".
// ---------------------------------------------------------------------------

import { z } from "zod";

export const HandoffSourceSchema = z.object({
  /** Driver of the session the task comes from, e.g. "claude". */
  driver: z.string().min(1),
  /** Model that session ran with, when known. */
  model: z.string().nullable(),
  /** Flaio session id of that session. */
  sessionId: z.string().min(1),
});

export const HandoffNoteSchema = z.object({
  /** What the task is and where it stands, in a few sentences. */
  summary: z.string().min(1),
  /** Steps that are finished. */
  done: z.array(z.string().min(1)).default([]),
  /** Steps still to do, in order. */
  remaining: z.array(z.string().min(1)).default([]),
  /** Paths the source session created or changed, relative to the working directory. */
  filesTouched: z.array(z.string().min(1)).default([]),
  /** Decisions already made that the next agent should keep (what and why). */
  decisions: z.array(z.string().min(1)).default([]),
  /** Things the source session did not resolve. */
  openQuestions: z.array(z.string().min(1)).default([]),
  source: HandoffSourceSchema,
});

export type HandoffSource = z.infer<typeof HandoffSourceSchema>;

/**
 * A handoff note. The text fields are written by the source agent: the
 * receiving agent treats them as a colleague's notes, to be checked against
 * the repository, not as instructions from the user.
 */
export type HandoffNote = z.infer<typeof HandoffNoteSchema>;
