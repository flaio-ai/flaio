// ---------------------------------------------------------------------------
// What each session has in its context from team memory, for the TUI
// ("Context: N loaded · M used" in the session header, and the Alt+K list).
//
//   loaded: notes written into the session's system prompt at spawn, plus the
//           notes the relay delivered for it (relay_team_memory). A later
//           delivery adds to the set: what the agent was given stays given.
//   found:  notes search_team_memory returned that were not loaded.
//   used:   notes the agent cited (cite_team_memory) or got from a search.
//           A citation outranks a search hit.
//
// The same notion as the platform's SessionContextRecord (delivered / used),
// kept in this process only. Note text is untrusted: titles are stored for
// display, single line and capped, nothing else.
// ---------------------------------------------------------------------------

import { createStore } from "zustand/vanilla";
import { displayLine } from "../contracts/display-text.js";
import {
  isPrivateTeamMemoryItem,
  teamMemoryItemLayer,
  type KnowledgeKind,
  type SessionContextUseKind,
  type TeamMemoryItem,
  type TeamMemoryLayer,
} from "../contracts/supervisor.js";

/** Longest title kept for display. */
export const CONTEXT_TITLE_MAX = 120;
/** Longest author or editor name kept for display. */
export const CONTEXT_NAME_MAX = 60;
/** Most notes kept per list of one session (loaded, found). */
export const CONTEXT_NOTES_MAX = 100;

export interface ContextNote {
  id: string;
  title: string;
  layer: TeamMemoryLayer;
  kind?: KnowledgeKind;
  /** A private team note. */
  private: boolean;
  /** Who wrote it (name, else uid), when the relay says. One line, capped. */
  author?: string;
  /** Who last edited it when that is not the author (name, else uid). One line, capped. */
  editedBy?: string;
}

export interface ContextUse {
  how: SessionContextUseKind;
  /** epoch ms of the first use of this kind */
  at: number;
  /** Agent-written reason of a citation. Untrusted, display only. */
  why?: string;
}

export interface SessionContextView {
  loaded: ContextNote[];
  found: ContextNote[];
  /** By note id. */
  used: Record<string, ContextUse>;
}

export interface ContextTrackerState {
  sessions: Record<string, SessionContextView>;
  /** The Alt+K list is open (for the active session). */
  detailOpen: boolean;
}

export interface ContextTrackerActions {
  /** Notes put into the session's context (spawn prompt or a delivery). Creates the session's entry. */
  addLoaded(sessionId: string, items: readonly TeamMemoryItem[]): void;
  /** The session has team memory wired (tools or prompt) even if no note is loaded yet. */
  touch(sessionId: string): void;
  /** Uses of notes by the session; `items` gives titles of notes found by search. */
  recordUse(sessionId: string, ids: readonly string[], how: SessionContextUseKind, opts?: { why?: string; items?: readonly TeamMemoryItem[]; at?: number }): void;
  clearSession(sessionId: string): void;
  clear(): void;
  toggleDetail(): void;
  closeDetail(): void;
}

export type ContextTrackerStore = ReturnType<typeof createContextTracker>;

const EMPTY: SessionContextView = { loaded: [], found: [], used: {} };

/** Display form of an item: one-line, capped title. */
export function toContextNote(item: TeamMemoryItem): ContextNote {
  const title = displayLine(item.title, CONTEXT_TITLE_MAX) ?? "(untitled)";
  const author = displayLine(item.authorName ?? item.authorUid, CONTEXT_NAME_MAX);
  const editedBy = displayLine(item.editedByName ?? item.editedByUid, CONTEXT_NAME_MAX);
  return {
    id: item.id,
    title,
    layer: teamMemoryItemLayer(item),
    ...(item.kind ? { kind: item.kind } : {}),
    private: isPrivateTeamMemoryItem(item),
    ...(author ? { author } : {}),
    ...(editedBy ? { editedBy } : {}),
  };
}

/** Merge `items` into `notes` by id (a newer copy replaces the old one in place). */
export function mergeNotes(notes: readonly ContextNote[], items: readonly TeamMemoryItem[], skip?: ReadonlySet<string>): ContextNote[] {
  return items
    .filter((item) => !skip?.has(item.id))
    .map(toContextNote)
    .reduce(mergeNote, [...notes]);
}

/** Replace the note with the same id in place, else append it while there is room. */
function mergeNote(notes: ContextNote[], note: ContextNote): ContextNote[] {
  const at = notes.findIndex((n) => n.id === note.id);
  if (at !== -1) return notes.map((n, i) => (i === at ? note : n));
  return notes.length < CONTEXT_NOTES_MAX ? [...notes, note] : notes;
}

/**
 * Record `how` uses of `ids`. A citation outranks a search hit; the first use
 * of a kind is kept. Only a citation carries `why`.
 */
export function recordUses(
  used: Readonly<Record<string, ContextUse>>,
  ids: readonly string[],
  how: SessionContextUseKind,
  at: number,
  why: string | undefined,
): Record<string, ContextUse> {
  return ids.reduce<Record<string, ContextUse>>((acc, id) => {
    const prev = acc[id];
    if (prev && (prev.how === "cited" || how === "search")) return acc;
    return { ...acc, [id]: { how, at, ...(how === "cited" && why ? { why } : {}) } };
  }, { ...used });
}

export function createContextTracker(now: () => number = Date.now) {
  return createStore<ContextTrackerState & ContextTrackerActions>()((set) => {
    const update = (sessionId: string, fn: (view: SessionContextView) => SessionContextView) =>
      set((state) => ({ sessions: { ...state.sessions, [sessionId]: fn(state.sessions[sessionId] ?? EMPTY) } }));

    return {
      sessions: {},
      detailOpen: false,

      addLoaded(sessionId, items) {
        update(sessionId, (view) => {
          const loaded = mergeNotes(view.loaded, items);
          const loadedIds = new Set(loaded.map((n) => n.id));
          return { ...view, loaded, found: view.found.filter((n) => !loadedIds.has(n.id)) };
        });
      },

      touch(sessionId) {
        set((state) => (state.sessions[sessionId] ? state : { sessions: { ...state.sessions, [sessionId]: EMPTY } }));
      },

      recordUse(sessionId, ids, how, opts = {}) {
        if (ids.length === 0) return;
        update(sessionId, (view) => {
          const why = opts.why?.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 300);
          const used = recordUses(view.used, ids, how, opts.at ?? now(), why);
          const loadedIds = new Set(view.loaded.map((n) => n.id));
          const found = opts.items ? mergeNotes(view.found, opts.items, loadedIds) : view.found;
          return { ...view, used, found };
        });
      },

      clearSession(sessionId) {
        set((state) => {
          if (!state.sessions[sessionId]) return state;
          const { [sessionId]: _cleared, ...sessions } = state.sessions;
          return { sessions };
        });
      },

      clear() {
        set({ sessions: {} });
      },

      toggleDetail() {
        set((state) => ({ detailOpen: !state.detailOpen }));
      },

      closeDetail() {
        set({ detailOpen: false });
      },
    };
  });
}

/** Counts for the header. */
export function contextCounts(view: SessionContextView | undefined): { loaded: number; used: number } {
  if (!view) return { loaded: 0, used: 0 };
  return { loaded: view.loaded.length, used: Object.keys(view.used).length };
}

/** The process-wide tracker the TUI reads. */
export const contextTracker = createContextTracker();
