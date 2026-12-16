// ---------------------------------------------------------------------------
// Team view state (TUI): the workspace's live sessions, answers in flight,
// who answered what, and the read-only watch. Zustand vanilla, like the rest
// of the CLI's stores. Every list here is capped: teammates' activity must
// never grow the CLI's memory without bound.
// ---------------------------------------------------------------------------

import { createStore } from "zustand/vanilla";
import type { AttentionResolution, SessionAttention } from "../../contracts/live-sessions.js";
import { needsYouKey, ownerLabel, sessionLabelFor } from "./needs-you.js";
import type { TeamSession } from "./team-session.js";

export type TeamConnectionStatus = "off" | "connecting" | "live" | "error";

/** Most entries in the "answered" list. */
export const ANSWERED_LIMIT = 20;
const ANSWERED_TEXT_MAX = 200;

export interface AnsweredRecord {
  key: string;
  sessionLabel: string;
  /** Whose session ("you" or a name). */
  owner: string;
  question: string;
  /** How it was answered ("allowed", the option, the text). Null when not known (answered elsewhere). */
  answer: string | null;
  /** Who answered: "you", a name, or where ("in the terminal"). */
  by: string;
  at: number;
}

export type PendingAnswer = { state: "sending" } | { state: "failed"; error: string };

export type WatchPhase =
  /** Asked the relay; waiting for output or the key. */
  | "joining"
  /** Output arrives. */
  | "live"
  /** The session is end-to-end encrypted and its CLI did not share the key (yet). */
  | "waiting_key"
  /** The session ended, or watching it was refused. */
  | "ended";

export interface WatchState {
  sessionId: string;
  owner: string;
  label: string;
  observed: boolean;
  phase: WatchPhase;
  encrypted: boolean;
  /** Output chunks dropped (too much, or arrived before the key). */
  dropped: number;
}

export interface TeamState {
  status: TeamConnectionStatus;
  /** Last error worth showing (not_member, sign-in, network). */
  error: string | null;
  workspaceId: string | null;
  workspaceName: string | null;
  myUid: string | null;
  sessions: TeamSession[];
  answered: AnsweredRecord[];
  pending: Record<string, PendingAnswer>;
  watch: WatchState | null;
}

const initialState = (): TeamState => ({
  status: "off",
  error: null,
  workspaceId: null,
  workspaceName: null,
  myUid: null,
  sessions: [],
  answered: [],
  pending: {},
  watch: null,
});

export const teamStore = createStore<TeamState>(() => initialState());

/** Reset (tests, sign-out). */
export function resetTeamStore(): void {
  teamStore.setState(initialState(), true);
}

function cut(text: string): string {
  return text.length <= ANSWERED_TEXT_MAX ? text : `${text.slice(0, ANSWERED_TEXT_MAX - 1)}…`;
}

/** Add to the "answered" list (newest first, capped, one entry per item). */
export function recordAnswered(entry: Omit<AnsweredRecord, "question" | "answer"> & { question: string; answer: string | null }): void {
  const record: AnsweredRecord = { ...entry, question: cut(entry.question), answer: entry.answer === null ? null : cut(entry.answer) };
  teamStore.setState((s) => ({
    answered: [record, ...s.answered.filter((a) => a.key !== record.key)].slice(0, ANSWERED_LIMIT),
  }));
}

export function setPendingAnswer(key: string, pending: PendingAnswer | null): void {
  teamStore.setState((s) => {
    const next = { ...s.pending };
    if (pending) next[key] = pending;
    else delete next[key];
    return { pending: next };
  });
}

/** Replace the workspace snapshot. */
export function setTeamSessions(sessions: TeamSession[]): void {
  teamStore.setState({ sessions });
}

/**
 * Who resolved a teammate's item, from the resolution the relay forwarded.
 * Answers you sent are recorded when the relay confirms them, so they are
 * skipped here.
 */
function resolvedBy(resolution: AttentionResolution, owner: string): string | null {
  switch (resolution.reason) {
    case "answered_local":
      return owner === "you" ? "you, in the terminal" : `${owner}, in the terminal`;
    case "answered_remote":
      return "a teammate";
    default:
      return null;
  }
}

/** Apply one relay_workspace_session_update. `limit` caps the list. */
export function applyTeamUpdate(
  update: { op: "upsert"; session: TeamSession } | { op: "remove"; sessionId: string },
  resolved: AttentionResolution[],
  limit: number,
  now: number = Date.now(),
): void {
  const state = teamStore.getState();
  const sessionId = update.op === "upsert" ? update.session.sessionId : update.sessionId;
  const before = state.sessions.find((s) => s.sessionId === sessionId);

  if (before && resolved.length > 0) {
    const owner = before.ownerUid !== null && before.ownerUid === state.myUid ? "you" : ownerLabel(before);
    for (const resolution of resolved) {
      const key = needsYouKey(sessionId, resolution.requestId);
      // Ours: recorded when relay_answer_attention_result confirmed it.
      if (state.answered.some((a) => a.key === key)) continue;
      const item: SessionAttention | undefined = before.attention.find((a) => a.requestId === resolution.requestId);
      const by = resolvedBy(resolution, owner);
      if (!item || !by) continue;
      recordAnswered({ key, sessionLabel: sessionLabelFor(before), owner, question: item.text, answer: null, by, at: resolution.at || now });
    }
  }

  teamStore.setState((s) => {
    if (update.op === "remove") return { sessions: s.sessions.filter((x) => x.sessionId !== sessionId) };
    const index = s.sessions.findIndex((x) => x.sessionId === sessionId);
    if (index >= 0) {
      const next = [...s.sessions];
      next[index] = update.session;
      return { sessions: next };
    }
    if (s.sessions.length >= limit) return {};
    return { sessions: [...s.sessions, update.session] };
  });
}

export function setWatch(watch: WatchState | null): void {
  teamStore.setState({ watch });
}

export function patchWatch(sessionId: string, patch: Partial<WatchState>): void {
  teamStore.setState((s) => (s.watch && s.watch.sessionId === sessionId ? { watch: { ...s.watch, ...patch } } : {}));
}
