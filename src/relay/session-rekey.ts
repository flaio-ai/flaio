// ---------------------------------------------------------------------------
// Rotating a session's end-to-end key without some of its viewers.
//
// When the owner stops sharing terminals with the team, read-only teammates
// already hold the session content key. Forgetting their key-encryption key
// is not enough: a new content key is made and wrapped only for the viewers
// that stay (the owner's own browsers, with the KEK and salt they derived),
// so a teammate who keeps watching can no longer decrypt.
// ---------------------------------------------------------------------------

import { generateSessionContentKey, wrapSessionContentKey, type SessionContentKey } from "./relay-crypto.js";
import type { CliToRelayMsg } from "./relay-protocol.js";

export interface ViewerKeyState {
  kek: CryptoKey;
  /** The salt sent with the wrapped key; the viewer derives its KEK from it again. */
  salt: string;
  keyDelivered: boolean;
}

export interface RekeyableSession {
  sessionId: string;
  sck: SessionContentKey | null;
  viewerKeys: ReadonlyMap<string, ViewerKeyState>;
}

export interface SessionKeys {
  sck: SessionContentKey;
  viewerKeys: Map<string, ViewerKeyState>;
}

export interface RekeyedSession<T extends RekeyableSession> {
  session: T;
  keys: SessionKeys;
  /** cli_wrapped_key for each viewer that keeps access. */
  messages: CliToRelayMsg[];
  previous: SessionContentKey;
}

type IsDropped = (sessionId: string, viewerId: string) => boolean;

function wrappedKeyMessage(sessionId: string, viewerId: string, salt: string, wrappedKey: string): CliToRelayMsg {
  return { type: "cli_wrapped_key", sessionId, viewerId, wrappedKey, salt };
}

/** A new content key for `session`, wrapped for the viewers `isDropped` keeps. */
async function rekeySession<T extends RekeyableSession>(session: T, previous: SessionContentKey, isDropped: IsDropped): Promise<RekeyedSession<T>> {
  const sck = await generateSessionContentKey();
  const kept = [...session.viewerKeys].filter(([viewerId]) => !isDropped(session.sessionId, viewerId));
  const messages = await Promise.all(
    kept.map(async ([viewerId, state]) =>
      wrappedKeyMessage(session.sessionId, viewerId, state.salt, await wrapSessionContentKey(sck, state.kek)),
    ),
  );
  return { session, keys: { sck, viewerKeys: new Map(kept) }, messages, previous };
}

function needsRekey(session: RekeyableSession, isDropped: IsDropped): boolean {
  return session.sck !== null && [...session.viewerKeys.keys()].some((viewerId) => isDropped(session.sessionId, viewerId));
}

/** New keys for every session some dropped viewer holds a key of. A session that fails is left out (logged). */
export async function rekeySessionsWithout<T extends RekeyableSession>(
  sessions: readonly T[],
  isDropped: IsDropped,
  log: (line: string) => void,
): Promise<RekeyedSession<T>[]> {
  const results = await Promise.all(
    sessions
      .filter((session) => needsRekey(session, isDropped))
      .map((session) =>
        session.sck
          ? rekeySession(session, session.sck, isDropped).catch((err: unknown) => {
              log(`relay: rotating the key of ${session.sessionId} failed: ${err instanceof Error ? err.message : String(err)}`);
              return null;
            })
          : Promise.resolve(null),
      ),
  );
  return results.filter((r): r is RekeyedSession<T> => r !== null);
}

/** Zero a replaced key's raw bytes (encryption uses its CryptoKey, not these). */
export function wipeKeyBytes(sck: SessionContentKey): void {
  sck.rawBytes.fill(0);
}

/**
 * Rotate the key of every session a dropped viewer holds, install the new keys
 * in the relay client's session records, wipe the old ones and send the new
 * key to the viewers that stay. Never rejects.
 */
export async function revokeDroppedViewerKeys<T extends RekeyableSession>(
  sessions: readonly T[],
  isDropped: IsDropped,
  send: (msg: CliToRelayMsg) => void,
  log: (line: string) => void,
): Promise<void> {
  const rekeyed = await rekeySessionsWithout(sessions, isDropped, log);
  rekeyed.forEach(({ session, keys, messages, previous }) => {
    // eslint-disable-next-line functional/immutable-data -- edge state of the relay connection: the session's E2E keys are replaced in its record
    Object.assign(session, keys);
    wipeKeyBytes(previous);
    messages.forEach(send);
  });
}
