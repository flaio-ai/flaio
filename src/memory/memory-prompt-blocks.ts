// ---------------------------------------------------------------------------
// The pieces of the team memory prompt: one note as a <team-note> block (the
// relay's framing, see contracts/team-note-prompt.ts, with the CLI's id,
// layer, visibility and date attributes added) and the fixed header text.
// Pure.
// ---------------------------------------------------------------------------

import {
  isPrivateTeamMemoryItem,
  teamMemoryItemLayer,
  type TeamMemoryItem,
  type TeamMemoryLayer,
} from "../contracts/supervisor.js";
import { attributeValue, formatTeamNoteBlock, TEAM_NOTE_TAG, TEAM_NOTES_PREAMBLE } from "../contracts/team-note-prompt.js";

const TRUNCATED = "\n[shortened: search_team_memory returns the full note]";

export const MEMORY_PROMPT_HEADING = "# Team memory (Flaio)";

export const LAYERING_NOTE =
  "The notes are layered narrowest first: this repository, its product, your team, then the whole organisation. When two notes disagree, the narrower one is more likely to apply here. Each block names its author, its layer and, when it has one, its kind (convention, gotcha, decision, summary).";

export const PRIVATE_NOTE_WARNING =
  "A note marked private to your team is a private team note: only members of your team get it. Do not copy its content into anything people outside the team can read (commits, pull requests, issues, notes for the whole organisation).";

export const LAYER_HEADINGS: Record<TeamMemoryLayer, string> = {
  repo: "## This repository",
  product: "## This product",
  team: "## Your team",
  org: "## The whole organisation",
};

/** The relay's preamble, naming the repository when known. */
export function notesPreamble(repoFullName: string | null | undefined): string {
  const repo = repoFullName ? attributeValue(repoFullName) : "";
  return repo ? `${TEAM_NOTES_PREAMBLE} These notes were recorded for ${repo}.` : TEAM_NOTES_PREAMBLE;
}

function shortened(body: string, bodyMax: number): string {
  const trimmed = body.trim();
  return trimmed.length > bodyMax ? trimmed.slice(0, bodyMax).trimEnd() + TRUNCATED : trimmed;
}

function updatedDay(updatedAt: number): string {
  return Number.isFinite(updatedAt) ? new Date(updatedAt).toISOString().slice(0, 10) : "unknown";
}

/** The attributes only the CLI adds: what cite_team_memory and the layering need. */
function localAttributes(entry: TeamMemoryItem): string {
  const visibility = isPrivateTeamMemoryItem(entry) ? ' visibility="private to your team"' : "";
  return `id="${attributeValue(entry.id)}" layer="${teamMemoryItemLayer(entry)}"${visibility} updated="${updatedDay(entry.updatedAt)}"`;
}

/** One note as a delimited block: author, last editor, kind and title, then the cleaned body. */
export function formatNoteBlock(entry: TeamMemoryItem, bodyMax: number): string {
  const block = formatTeamNoteBlock({
    title: entry.title,
    body: shortened(entry.body, bodyMax),
    kind: entry.kind,
    author: entry.authorName ?? entry.authorUid,
    editedBy: entry.editedByName ?? entry.editedByUid,
    editedByOthers: entry.editedByOthers,
  });
  return block.replace(`<${TEAM_NOTE_TAG} `, `<${TEAM_NOTE_TAG} ${localAttributes(entry)} `);
}

/** "id (layer)" or "id (layer, private to your team)". */
function noteIdLabel(entry: TeamMemoryItem): string {
  const privacy = isPrivateTeamMemoryItem(entry) ? ", private to your team" : "";
  return `${attributeValue(entry.id)} (${teamMemoryItemLayer(entry)}${privacy})`;
}

/** The ids of notes rendered by the relay (its blocks carry none), in block order. */
export function noteIdsLine(entries: readonly TeamMemoryItem[]): string {
  return `Note ids, in the order of the blocks above: ${entries.map(noteIdLabel).join("; ")}.`;
}
