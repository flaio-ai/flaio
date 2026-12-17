// ---------------------------------------------------------------------------
// Terminal sharing turned off: rotate the E2E key of every session a
// read-only viewer holds (or ever held), and once the owner's browsers have
// had time to unwrap the new key, send them the replay buffer again under it
// (they drop output while they unwrap). The relay client supplies its state.
// ---------------------------------------------------------------------------

import type { CliToRelayMsg } from "./relay-protocol.js";
import { revokeDroppedViewerKeys, type RekeyableSession } from "./session-rekey.js";

/** How long the owner's browsers get to unwrap a rotated key before the replay buffer is sent again. */
export const REKEY_REPLAY_DELAY_MS = 1_500;

export interface RotationHost<T extends RekeyableSession> {
  sessions: readonly T[];
  isDropped: (sessionId: string, viewerId: string) => boolean;
  send: (msg: CliToRelayMsg) => void;
  log: (line: string) => void;
  /** The session record is still the live one (not closed or re-tracked). */
  isTracked: (session: T) => boolean;
  resendReplay: (session: T) => Promise<void>;
}

function scheduleReplay<T extends RekeyableSession>(host: RotationHost<T>, session: T): void {
  setTimeout(() => {
    if (!host.isTracked(session)) return;
    host.resendReplay(session).catch((err: unknown) => host.log(`relay: replay after key rotation failed: ${String(err)}`));
  }, REKEY_REPLAY_DELAY_MS);
}

/** Rotate the keys away from read-only viewers; never rejects. */
export function rotateKeysAwayFromTeammates<T extends RekeyableSession>(host: RotationHost<T>): void {
  void revokeDroppedViewerKeys(host.sessions, host.isDropped, {
    send: host.send,
    log: host.log,
    onRotated: (session) => scheduleReplay(host, session),
  });
}
