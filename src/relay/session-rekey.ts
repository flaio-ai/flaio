// ---------------------------------------------------------------------------
// Rotating a session's end-to-end key without some of its viewers.
//
// When the owner stops sharing terminals with the team, read-only teammates
// already hold the session content key. Forgetting their key-encryption key
// is not enough: a new content key is made and wrapped only for the viewers
// that stay (the owner's own browsers, with the KEK and salt they derived),
// so a teammate who keeps watching can no longer decrypt.
//
// A session is rotated when a read-only viewer holds a key now, and also when
// one EVER got its key (`keyGivenToReadonly`): a teammate who left, or whose
// entry was cleared on a reconnect, still has the old key.
//
// The swap is one synchronous step after the new key exists: the dropped
// viewers are taken out of the session's own map, the key is replaced and the
// old one wiped. Only then are the keys wrapped and sent, so a viewer whose
// key exchange finishes meanwhile is never lost (see wrapForCurrentKey for
// the exchange that started before the swap).
// ---------------------------------------------------------------------------

import { generateSessionContentKey, wrapSessionContentKey, type SessionContentKey } from "./relay-crypto.js";
import type { CliToRelayMsg } from "./relay-protocol.js";

export interface ViewerKeyState {
  kek: CryptoKey;
  /** The salt sent with the wrapped key; the viewer derives its KEK from it again. */
  salt: string;
  keyDelivered: boolean;
}

/** The E2E fields of the relay client's session record (changed in place, at the edge). */
export interface RekeyableSession {
  sessionId: string;
  sck: SessionContentKey | null;
  viewerKeys: Map<string, ViewerKeyState>;
  /** The current key was ever given to a read-only viewer. */
  keyGivenToReadonly: boolean;
}

export type IsDropped = (sessionId: string, viewerId: string) => boolean;

export interface RekeyDeps {
  generateKey?: () => Promise<SessionContentKey>;
  wrap?: (sck: SessionContentKey, kek: CryptoKey) => Promise<string>;
}

function wrappedKeyMessage(sessionId: string, viewerId: string, salt: string, wrappedKey: string): CliToRelayMsg {
  return { type: "cli_wrapped_key", sessionId, viewerId, wrappedKey, salt };
}

/** Zero a replaced key's raw bytes (encryption uses its CryptoKey, not these). */
export function wipeKeyBytes(sck: SessionContentKey): void {
  sck.rawBytes.fill(0);
}

/** The session must get a new key: a dropped viewer holds the current one, or a read-only viewer ever did. */
export function needsRekey(session: RekeyableSession, isDropped: IsDropped): boolean {
  if (session.sck === null) return false;
  return session.keyGivenToReadonly || [...session.viewerKeys.keys()].some((viewerId) => isDropped(session.sessionId, viewerId));
}

/** Install `sck` in one synchronous step: drop the dropped viewers, replace and wipe the old key. */
function swapKey(session: RekeyableSession, sck: SessionContentKey, isDropped: IsDropped): void {
  const previous = session.sck;
  [...session.viewerKeys.keys()]
    .filter((viewerId) => isDropped(session.sessionId, viewerId))
    // eslint-disable-next-line functional/immutable-data -- edge state of the relay connection: dropped viewers leave the session's key map
    .forEach((viewerId) => session.viewerKeys.delete(viewerId));
  // eslint-disable-next-line functional/immutable-data -- edge state of the relay connection: the session's E2E key is replaced in its record
  Object.assign(session, { sck, keyGivenToReadonly: false });
  if (previous) wipeKeyBytes(previous);
}

/** cli_wrapped_key for every viewer the session keeps, with the key it has now. */
async function wrappedKeysForViewers(session: RekeyableSession, sck: SessionContentKey, wrap: NonNullable<RekeyDeps["wrap"]>): Promise<CliToRelayMsg[]> {
  return Promise.all(
    [...session.viewerKeys].map(async ([viewerId, state]) =>
      wrappedKeyMessage(session.sessionId, viewerId, state.salt, await wrap(sck, state.kek)),
    ),
  );
}

/**
 * Rotate one session's key; resolves to the key messages for the viewers that
 * stay, or null when an overlapping rotation replaced the key while these were
 * wrapped (they would hand out a key the session no longer uses).
 */
export async function rotateSessionKey(session: RekeyableSession, isDropped: IsDropped, deps: RekeyDeps = {}): Promise<CliToRelayMsg[] | null> {
  const sck = await (deps.generateKey ?? generateSessionContentKey)();
  swapKey(session, sck, isDropped);
  const messages = await wrappedKeysForViewers(session, sck, deps.wrap ?? wrapSessionContentKey);
  return session.sck === sck ? messages : null;
}

export interface RevokeOptions<T extends RekeyableSession> extends RekeyDeps {
  send: (msg: CliToRelayMsg) => void;
  log: (line: string) => void;
  /** After a session's new key went to the viewers that stay (e.g. resend its replay buffer). */
  onRotated?: (session: T) => void;
}

/**
 * Rotate the key of every session a dropped viewer holds (or a read-only
 * viewer ever held), send the new key to the viewers that stay, then call
 * `onRotated`. A session that fails is logged and left out. Never rejects.
 */
export async function revokeDroppedViewerKeys<T extends RekeyableSession>(
  sessions: readonly T[],
  isDropped: IsDropped,
  opts: RevokeOptions<T>,
): Promise<void> {
  await Promise.all(
    sessions
      .filter((session) => needsRekey(session, isDropped))
      .map((session) =>
        rotateSessionKey(session, isDropped, opts)
          .then((messages) => {
            if (messages === null) return;
            messages.forEach(opts.send);
            opts.onRotated?.(session);
          })
          .catch((err: unknown) => {
            opts.log(`relay: rotating the key of ${session.sessionId} failed: ${err instanceof Error ? err.message : String(err)}`);
          }),
      ),
  );
}

/** A viewer got the session key: remember its KEK, and whether a read-only viewer ever had this key. */
export function recordViewerKey(session: RekeyableSession, viewerId: string, state: ViewerKeyState, readonly: boolean): void {
  // eslint-disable-next-line functional/immutable-data -- edge state of the relay connection: the session's viewer key map
  session.viewerKeys.set(viewerId, state);
  // eslint-disable-next-line functional/immutable-data -- edge state of the relay connection: set once, cleared by the next rotation
  if (readonly) Object.assign(session, { keyGivenToReadonly: true });
}

/**
 * A viewer's key wrapped with the session's CURRENT key. A rotation that
 * swapped the key while the wrap ran makes it wrap again with the new one,
 * so a viewer whose exchange overlapped a rotation never keeps the old key.
 */
export async function wrapForCurrentKey(
  session: Pick<RekeyableSession, "sck">,
  kek: CryptoKey,
  wrap: NonNullable<RekeyDeps["wrap"]> = wrapSessionContentKey,
): Promise<string | null> {
  const sck = session.sck;
  if (!sck) return null;
  const wrapped = await wrap(sck, kek);
  return session.sck === sck ? wrapped : wrapForCurrentKey(session, kek, wrap);
}
