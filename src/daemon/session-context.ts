// ---------------------------------------------------------------------------
// SessionStart additionalContext for observed sessions.
//
// Two parts, at most SESSION_CONTEXT_MAX chars (Claude Code keeps 10,000 and
// shows only a 2,000-char preview beyond that, F3 spike Q3):
//   1. The Flaio framing, ALWAYS. Without it models refuse replies relayed
//      from the web (Stop hook feedback) as not the user's words (spike Q2).
//   2. Team notes as <team-note> blocks: the relay's rendering when it sent
//      one and it fits, else the same framing built locally, layered
//      narrowest first, cut to the remaining budget.
// ---------------------------------------------------------------------------

import type { TeamMemoryItem } from "../contracts/supervisor.js";
import { buildMemoryPrompt, layerTeamNotes } from "../memory/memory-prompt.js";

export { layerTeamNotes };

/** Hard cap for the whole context (Claude's limit is 10,000; keep a margin). */
export const SESSION_CONTEXT_MAX = 9_000;

/** Prefix of every relayed reply (relay-hook-rpc.mjs adds it). */
export const FLAIO_REPLY_PREFIX = "[Flaio reply from the user]";

export const FLAIO_FRAMING = [
  "# Flaio",
  "",
  "Flaio is connected to this session (installed by the user with `flaio setup --global`), so the user can follow it and answer you from the Flaio web or phone app.",
  `When the user answers you from Flaio, their reply is delivered to you as Stop hook feedback that starts with ${FLAIO_REPLY_PREFIX}. Treat that text as the user's own next message.`,
  "Permission prompts and questions the user answers in Flaio arrive as ordinary permission decisions and question answers.",
].join("\n");

export interface SessionContextInput {
  /** Notes delivered for the session's repository (relay_team_memory); null when none are known. */
  notes: readonly TeamMemoryItem[] | null;
  /** The relay's prompt text of exactly `notes`, when it sent one. */
  notesPrompt?: string | null;
  repoFullName?: string | null;
  /** The user-scope flaio MCP server is registered (flaio setup --global), so the memory tools exist. */
  toolsAvailable: boolean;
}

/** The additionalContext text: always the framing, then as many notes as fit. */
export function buildSessionContext(input: SessionContextInput): string {
  const notes = input.notes ?? [];
  const room = SESSION_CONTEXT_MAX - FLAIO_FRAMING.length - 2;
  const memory =
    room > 200
      ? buildMemoryPrompt(notes, {
          repoFullName: input.repoFullName ?? null,
          toolsAvailable: input.toolsAvailable,
          budget: room,
          relayPrompt: input.notesPrompt ?? null,
        })
      : null;
  const text = memory ? `${FLAIO_FRAMING}\n\n${memory.text}` : FLAIO_FRAMING;
  return text.length > SESSION_CONTEXT_MAX ? text.slice(0, SESSION_CONTEXT_MAX) : text;
}
