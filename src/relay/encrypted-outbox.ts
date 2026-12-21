import { encryptData, type EncryptedPayload, type SessionContentKey } from "./relay-crypto.js";
import type { CliEncryptedPtyDataMsg } from "./relay-protocol.js";

export interface EncryptedOutbox<T> {
  enqueue(plaintexts: readonly string[], deliver: (encrypted: T) => void): Promise<void>;
}

interface OutboxDeps<T> {
  encrypt: (plaintext: string) => Promise<T>;
  onError: (err: unknown) => void;
}

type Encrypted<T> = { ok: true; payloads: T[] } | { ok: false; error: unknown };

function reportSafely(onError: (err: unknown) => void, err: unknown): void {
  try {
    onError(err);
  } catch {
    return;
  }
}

export function createEncryptedOutbox<T>({ encrypt, onError }: OutboxDeps<T>): EncryptedOutbox<T> {
  const queue = { tail: Promise.resolve() };
  return {
    enqueue(plaintexts, deliver) {
      const encrypted: Promise<Encrypted<T>> = Promise.all(plaintexts.map(encrypt)).then(
        (payloads) => ({ ok: true, payloads }),
        (error: unknown) => ({ ok: false, error }),
      );
      const delivered = queue.tail
        .then(() => encrypted)
        .then((result) => (result.ok ? result.payloads.forEach(deliver) : reportSafely(onError, result.error)))
        .catch((err: unknown) => reportSafely(onError, err));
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

export interface PtyOutbox {
  sendLive(output: string): Promise<void>;
  sendReplay(chunks: readonly string[]): Promise<void>;
}

interface PtyOutboxDeps {
  stream: () => PtyStream;
  sendLive: (msg: CliEncryptedPtyDataMsg) => void;
  sendReplay: (msg: CliEncryptedPtyDataMsg) => void;
  onError: (err: unknown) => void;
  onEncrypted?: (encryptMs: number, plaintext: string) => void;
}

function timedEncrypt(
  stream: PtyStream,
  text: string,
  onEncrypted: PtyOutboxDeps["onEncrypted"],
): Promise<EncryptedPayload> {
  if (!stream.sck) return Promise.reject(new Error(`no session key for ${stream.sessionId}`));
  const started = performance.now();
  return encryptData(Buffer.from(text, "utf-8"), stream.sck).then((payload) => {
    onEncrypted?.(performance.now() - started, text);
    return payload;
  });
}

export function createPtyOutbox({ stream, sendLive, sendReplay, onError, onEncrypted }: PtyOutboxDeps): PtyOutbox {
  const outbox = createEncryptedOutbox({ encrypt: (text) => timedEncrypt(stream(), text, onEncrypted), onError });
  const message = (data: EncryptedPayload): CliEncryptedPtyDataMsg => {
    const target = stream();
    // eslint-disable-next-line functional/immutable-data -- the stream's sequence counter is shared with the relay client
    return { type: "cli_encrypted_pty_data", sessionId: target.sessionId, data, seq: target.encryptSeq++ };
  };
  return {
    sendLive: (output) => outbox.enqueue([output], (data) => sendLive(message(data))),
    sendReplay: (chunks) => outbox.enqueue(chunks, (data) => sendReplay(message(data))),
  };
}
