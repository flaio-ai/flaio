import { encryptData, type EncryptedPayload, type SessionContentKey } from "./relay-crypto.js";
import type { CliEncryptedPtyDataMsg } from "./relay-protocol.js";

export interface EncryptedOutbox {
  enqueue(plaintexts: readonly string[]): Promise<void>;
}

interface OutboxDeps<T> {
  encrypt: (plaintext: string) => Promise<T>;
  deliver: (encrypted: T) => void;
  onError: (err: unknown) => void;
}

type Encrypted<T> = { ok: true; payloads: T[] } | { ok: false; error: unknown };

export function createEncryptedOutbox<T>({ encrypt, deliver, onError }: OutboxDeps<T>): EncryptedOutbox {
  const queue = { tail: Promise.resolve() };
  return {
    enqueue(plaintexts) {
      const encrypted: Promise<Encrypted<T>> = Promise.all(plaintexts.map(encrypt)).then(
        (payloads) => ({ ok: true, payloads }),
        (error: unknown) => ({ ok: false, error }),
      );
      const delivered = queue.tail
        .then(() => encrypted)
        .then((result) => (result.ok ? result.payloads.forEach(deliver) : onError(result.error)))
        .catch(onError);
      // eslint-disable-next-line functional/immutable-data -- the outbox's in-memory queue tail must advance per send
      queue.tail = delivered;
      return delivered;
    },
  };
}

export interface PtyStream {
  sessionId: string;
  sck: SessionContentKey | null;
  encryptSeq: number;
}

function encryptForStream(stream: PtyStream, text: string): Promise<EncryptedPayload> {
  return stream.sck
    ? encryptData(Buffer.from(text, "utf-8"), stream.sck)
    : Promise.reject(new Error(`no session key for ${stream.sessionId}`));
}

export function createPtyOutbox(
  stream: () => PtyStream,
  send: (msg: CliEncryptedPtyDataMsg) => void,
  onError: (err: unknown) => void,
): EncryptedOutbox {
  return createEncryptedOutbox({
    encrypt: (text) => encryptForStream(stream(), text),
    deliver: (data) => {
      const target = stream();
      // eslint-disable-next-line functional/immutable-data -- the stream's sequence counter is shared with the relay client
      send({ type: "cli_encrypted_pty_data", sessionId: target.sessionId, data, seq: target.encryptSeq++ });
    },
    onError,
  });
}
