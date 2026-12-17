// What the Alt+K context panel lists: each note as a line, the agent's reason
// under a cited one, and which notes fit the rows available. Pure.

import type { ContextNote, ContextUse, SessionContextView } from "../memory/context-tracker.js";
import { contextCounts } from "../memory/context-tracker.js";
import { LAYER_ORDER } from "../memory/memory-prompt.js";
import { truncateToWidth } from "../terminal/span-ansi.js";

const LAYER_LABELS: Record<ContextNote["layer"], string> = {
  repo: "repo",
  product: "product",
  team: "team",
  org: "org",
};

/** Indent of the second line of a row (under the title). */
const REASON_INDENT = 2 + 8 + 11;

/** Rows taken by the header, blank lines, the two section titles and the footer. */
const PANEL_CHROME_ROWS = 10;

/** Notes layered narrowest first, stable within a layer. */
export function sortLayered(notes: readonly ContextNote[]): ContextNote[] {
  return [...notes].sort((a, b) => LAYER_ORDER.indexOf(a.layer) - LAYER_ORDER.indexOf(b.layer));
}

function usageLabel(use: ContextUse | undefined): string {
  if (!use) return "";
  return use.how === "cited" ? "cited" : "found by search";
}

/** " · by Ana, edited by Sam"; "" when the relay sent no author (older relays). */
export function attributionText(note: Pick<ContextNote, "author" | "editedBy">): string {
  const author = note.author ? `by ${note.author}` : "";
  const editor = note.editedBy ? `edited by ${note.editedBy}` : "";
  const parts = [author, editor].filter((part) => part !== "");
  return parts.length > 0 ? ` · ${parts.join(", ")}` : "";
}

/** One note row as plain text, at most `width` columns. */
export function contextRowText(note: ContextNote, use: ContextUse | undefined, width: number): string {
  const mark = use ? "●" : "○";
  const layer = LAYER_LABELS[note.layer].padEnd(8);
  const kind = (note.kind ?? "").padEnd(11);
  const priv = note.private ? "private · " : "";
  const tail = use ? `  (${usageLabel(use)})` : "";
  return truncateToWidth(`${mark} ${layer}${kind}${priv}${note.title}${attributionText(note)}${tail}`, width);
}

/** The agent's reason for a citation, on the line under the note. */
export function contextReasonText(use: ContextUse | undefined, width: number): string | null {
  if (use?.how !== "cited" || !use.why) return null;
  return truncateToWidth(`${" ".repeat(REASON_INDENT)}“${use.why}”`, width);
}

interface RowFit {
  shown: ContextNote[];
  rowsLeft: number;
  full: boolean;
}

/** The leading notes that fit in `rows` rows, given how many rows each note takes. */
export function fitRows(notes: readonly ContextNote[], rows: number, rowsOf: (note: ContextNote) => number): ContextNote[] {
  return notes.reduce<RowFit>(
    (fit, note) => {
      if (fit.full) return fit;
      const need = rowsOf(note);
      if (need > fit.rowsLeft) return { ...fit, full: true };
      return { shown: [...fit.shown, note], rowsLeft: fit.rowsLeft - need, full: false };
    },
    { shown: [], rowsLeft: rows, full: false },
  ).shown;
}

export interface ContextPanelLayout {
  loaded: ContextNote[];
  found: ContextNote[];
  /** Notes that did not fit. */
  hidden: number;
  counts: { loaded: number; used: number };
}

/** Loaded notes first, then found ones, in the rows left by the panel's chrome (a cited note with a reason takes two). */
export function contextPanelLayout(view: SessionContextView | undefined, width: number, maxRows: number): ContextPanelLayout {
  const loaded = sortLayered(view?.loaded ?? []);
  const found = sortLayered(view?.found ?? []);
  const room = Math.max(1, maxRows - PANEL_CHROME_ROWS);
  const rowsOf = (note: ContextNote) => (contextReasonText(view?.used[note.id], width) ? 2 : 1);
  const shownLoaded = fitRows(loaded, room, rowsOf);
  const loadedRows = shownLoaded.reduce((n, note) => n + rowsOf(note), 0);
  const shownFound = fitRows(found, room - loadedRows, rowsOf);
  const { loaded: nLoaded, used: nUsed } = contextCounts(view);
  return {
    loaded: shownLoaded,
    found: shownFound,
    hidden: loaded.length + found.length - shownLoaded.length - shownFound.length,
    counts: { loaded: nLoaded, used: nUsed },
  };
}
