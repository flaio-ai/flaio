// ---------------------------------------------------------------------------
// Who is watching each session, and who may type into it.
//
// The relay tells the CLI about every viewer (relay_viewer_joined) and marks a
// teammate's read-only watch with `readonly: true` (web_watch_session_readonly).
// Read-only viewers get the E2E key wrapped like any viewer, so they can read
// an encrypted session, but their input is refused here as well as on the
// relay: the relay is the first line, this is the second.
// ---------------------------------------------------------------------------

export class ViewerAccess {
  /** sessionId -> viewer ids the relay marked read-only. */
  private readonly readonlyViewers = new Map<string, Set<string>>();

  /** A viewer joined, or offered its key (both carry the read-only flag). */
  note(sessionId: string, viewerId: string, readonly: boolean | undefined): void {
    if (!readonly) return;
    let set = this.readonlyViewers.get(sessionId);
    if (!set) {
      set = new Set();
      this.readonlyViewers.set(sessionId, set);
    }
    set.add(viewerId);
  }

  /** The viewer left the session. */
  leave(sessionId: string, viewerId: string): void {
    const set = this.readonlyViewers.get(sessionId);
    if (!set) return;
    set.delete(viewerId);
    if (set.size === 0) this.readonlyViewers.delete(sessionId);
  }

  /** The session ended: forget its viewers. */
  forgetSession(sessionId: string): void {
    this.readonlyViewers.delete(sessionId);
  }

  /** The relay connection dropped: every viewer must join again. */
  clear(): void {
    this.readonlyViewers.clear();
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
