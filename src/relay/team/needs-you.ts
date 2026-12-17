// ---------------------------------------------------------------------------
// "Needs you": open attention items from your own sessions and your
// teammates' questions, as one list the TUI shows and answers from.
//
// Your own sessions are read locally (they are answered straight into the
// PTY, relay or not). Teammates' sessions come from the workspace stream; a
// session of this process that the stream echoes back is shown once, from the
// local copy (same id and your uid: local session ids are only unique per CLI).
//
// Who may answer what follows the relay: a permission prompt (approval) is
// the owner's alone, since approving a tool on someone's machine is control
// of that machine, so a teammate's approval is not listed here (like the web's
// strip); it shows on their Live now row. A teammate's question can be
// answered by any member. ci_failed and stuck items are information: listed
// for everyone, answerable (stuck) only on your own sessions.
// ---------------------------------------------------------------------------

import type { AttentionAnswer, SessionAttention } from "../../contracts/live-sessions.js";
import type { TeamSession } from "./team-session.js";

export interface LocalAttentionSource {
  sessionId: string;
  /** What the row calls the session (repo folder, "Orchestrator"). */
  label: string;
  attention: readonly SessionAttention[];
}

export type NeedsYouAnswerMode =
  /** Allow / deny (your own permission prompt). */
  | "approval"
  /** Pick an option, or reply with text. */
  | "options"
  /** Reply with text. */
  | "text"
  /** Nothing to answer here (another person's approval, CI, stuck). */
  | "none";

export interface NeedsYouItem {
  /** sessionId + requestId */
  key: string;
  sessionId: string;
  requestId: string;
  attention: SessionAttention;
  mine: boolean;
  /** "you", or the teammate's name. */
  owner: string;
  sessionLabel: string;
  mode: NeedsYouAnswerMode;
  /** Why it cannot be answered here, when mode is "none". */
  note: string | null;
}

export function needsYouKey(sessionId: string, requestId: string): string {
  return `${sessionId}\u0000${requestId}`;
}

/** Last path segment of a cwd, or the repo name. */
export function sessionLabelFor(session: Pick<TeamSession, "cwd" | "repoFullName" | "kind" | "displayName">): string {
  if (session.kind === "orchestrator") return "Orchestrator";
  const base = session.cwd.split(/[\\/]/).filter(Boolean).at(-1);
  if (base) return base;
  if (session.repoFullName) return session.repoFullName.split("/").at(-1) ?? session.repoFullName;
  return session.displayName;
}

/** What a row calls one of this process's sessions. */
export function localSessionLabel(session: { cwd: string; isOrchestrator?: boolean }): string {
  if (session.isOrchestrator) return "Orchestrator";
  return session.cwd.split(/[\\/]/).filter(Boolean).pop() ?? session.cwd;
}

/** A teammate's display name; "a teammate" when the relay did not send one. */
export function ownerLabel(session: Pick<TeamSession, "ownerName">): string {
  return session.ownerName ?? "a teammate";
}

function modeFor(attention: SessionAttention, mine: boolean): { mode: NeedsYouAnswerMode; note: string | null } {
  switch (attention.kind) {
    case "approval":
      return mine ? { mode: "approval", note: null } : { mode: "none", note: "only the owner can approve" };
    case "question":
      return { mode: attention.options && attention.options.length > 0 ? "options" : "text", note: null };
    case "ci_failed":
      return { mode: "none", note: "CI failed" };
    case "stuck":
      return { mode: mine ? "text" : "none", note: mine ? null : "looks stuck" };
  }
}

export interface BuildNeedsYouInput {
  local: readonly LocalAttentionSource[];
  team: readonly TeamSession[];
  myUid: string | null;
}

/** The items of one of this process's sessions. */
function localItems(source: LocalAttentionSource): NeedsYouItem[] {
  return source.attention.map((attention) => ({
    key: needsYouKey(source.sessionId, attention.requestId),
    sessionId: source.sessionId,
    requestId: attention.requestId,
    attention,
    mine: true,
    owner: "you",
    sessionLabel: source.label,
    ...modeFor(attention, true),
  }));
}

/** The listed items of a session from the workspace stream. */
function streamedItems(session: TeamSession, isMine: boolean): NeedsYouItem[] {
  // Same rule as the web home (web-app models/live/logic.ts): a teammate's
  // permission prompt is the owner's alone, so it stays on their Live now
  // row ("permission: Bash"). Their questions, CI failures and stuck
  // agents are listed.
  const listed = isMine ? session.attention : session.attention.filter((attention) => attention.kind !== "approval");
  return listed.map((attention) => ({
    key: needsYouKey(session.sessionId, attention.requestId),
    sessionId: session.sessionId,
    requestId: attention.requestId,
    attention,
    mine: isMine,
    owner: isMine ? "you" : ownerLabel(session),
    sessionLabel: sessionLabelFor(session),
    ...modeFor(attention, isMine),
  }));
}

/** Oldest first (a stable sort: items of the same age keep their order). */
const oldestFirst = (items: readonly NeedsYouItem[]): NeedsYouItem[] =>
  [...items].sort((a, b) => a.attention.createdAt - b.attention.createdAt);

/** Your items first, then teammates', each oldest first. */
export function buildNeedsYou({ local, team, myUid }: BuildNeedsYouInput): NeedsYouItem[] {
  const localIds = new Set(local.map((source) => source.sessionId));
  const mine = oldestFirst(local.flatMap(localItems));
  const theirs = oldestFirst(
    team.flatMap((session) => {
      const isMine = myUid !== null && session.ownerUid === myUid;
      // This process's own session, as the stream echoes it back.
      return isMine && localIds.has(session.sessionId) ? [] : streamedItems(session, isMine);
    }),
  );
  // A session of yours seen only through the stream (another machine) is still yours.
  const remoteMine = theirs.filter((i) => i.mine);
  return [...mine, ...remoteMine, ...theirs.filter((i) => !i.mine)];
}

/**
 * The answer a key press gives for an item, or null when the key means
 * nothing for it. Digits pick options (1-based), y/n allow or deny.
 */
export function answerForKey(item: NeedsYouItem, input: string): AttentionAnswer | null {
  if (item.mode === "approval") {
    if (input === "y") return { type: "allow" };
    if (input === "n") return { type: "deny" };
    return null;
  }
  if (item.mode === "options" && /^[1-9]$/.test(input)) {
    const option = item.attention.options?.[Number(input) - 1];
    return option === undefined ? null : { type: "option", option };
  }
  return null;
}

/** Text replies are possible for questions (with or without options) and your own stuck sessions. */
export function canReplyWithText(item: NeedsYouItem): boolean {
  return item.mode === "options" || item.mode === "text";
}

/** How an answer reads in the "answered" list. */
export function describeAnswer(answer: AttentionAnswer): string {
  switch (answer.type) {
    case "allow":
      return "allowed";
    case "deny":
      return "denied";
    case "option":
      return answer.option;
    case "text":
      return answer.text;
  }
}
