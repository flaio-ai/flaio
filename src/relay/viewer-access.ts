// ---------------------------------------------------------------------------
// Who is watching each session, and who may type into it.
//
// The relay tells the CLI about every viewer (relay_viewer_joined) and marks a
// teammate's read-only watch with `readonly: true` (web_watch_session_readonly).
// Read-only viewers get the E2E key wrapped like any viewer, so they can read
// an encrypted session, but their input is refused here as well as on the
// relay: the relay is the first line, this is the second.
// ---------------------------------------------------------------------------

import { mapWith, mapWithout } from "./readonly-map.js";

type ReadonlyViewers = ReadonlyMap<string, ReadonlySet<string>>;

/** `viewers` with `viewerId` marked read-only on `sessionId`. */
export function withReadonlyViewer(viewers: ReadonlyViewers, sessionId: string, viewerId: string): ReadonlyViewers {
  return mapWith(viewers, sessionId, new Set([...(viewers.get(sessionId) ?? []), viewerId]));
}

/** `viewers` without `viewerId` on `sessionId`; a session left with none is dropped. */
export function withoutReadonlyViewer(viewers: ReadonlyViewers, sessionId: string, viewerId: string): ReadonlyViewers {
  const current = viewers.get(sessionId);
  if (!current) return viewers;
  const remaining = [...current].filter((id) => id !== viewerId);
  return remaining.length > 0 ? mapWith(viewers, sessionId, new Set(remaining)) : mapWithout(viewers, sessionId);
}

/**
 * May this viewer get the session's E2E key? A teammate's read-only watch
 * only when the owner shares terminals with the team (the relay refuses such
 * a watch too; this keeps an encrypted terminal closed if it does not).
 */
export function mayShareKeyWith(readonly: boolean | undefined, shareTerminalWithTeam: boolean): boolean {
  return !readonly || shareTerminalWithTeam;
}

/** Edge state of the relay client: it replaces its own map as viewers come and go. */
export class ViewerAccess {
  /** sessionId -> viewer ids the relay marked read-only. */
  private readonlyViewers: ReadonlyViewers = new Map();

  /** A viewer joined, or offered its key (both carry the read-only flag). */
  note(sessionId: string, viewerId: string, readonly: boolean | undefined): void {
    if (!readonly) return;
    this.readonlyViewers = withReadonlyViewer(this.readonlyViewers, sessionId, viewerId);
  }

  /** The viewer left the session. */
  leave(sessionId: string, viewerId: string): void {
    this.readonlyViewers = withoutReadonlyViewer(this.readonlyViewers, sessionId, viewerId);
  }

  /** The session ended: forget its viewers. */
  forgetSession(sessionId: string): void {
    this.readonlyViewers = mapWithout(this.readonlyViewers, sessionId);
  }

  /** The relay connection dropped: every viewer must join again. */
  clear(): void {
    this.readonlyViewers = new Map();
  }

  isReadonly(sessionId: string, viewerId: string): boolean {
    return this.readonlyViewers.get(sessionId)?.has(viewerId) ?? false;
  }

  /** May input (keys, encrypted keys) from this viewer reach the session? */
  mayInput(sessionId: string, viewerId: string | undefined): boolean {
    if (viewerId === undefined) return true;
    return !this.isReadonly(sessionId, viewerId);
  }

  /** Teammates watching the session read-only right now. */
  readonlyCount(sessionId: string): number {
    return this.readonlyViewers.get(sessionId)?.size ?? 0;
  }
}
