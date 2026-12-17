// ---------------------------------------------------------------------------
// One read-only watch of a teammate's session (edge state of TeamClient): its
// screen or transcript, and for an end-to-end encrypted session the key
// exchange and the ordered decrypt queue.
//
// The classes here hold socket-side state that changes as messages arrive;
// they only change their own fields. Everything they compute lives in pure
// helpers (team-messages.ts).
// ---------------------------------------------------------------------------

import {
  decryptData,
  deriveKeyEncryptionKey,
  importPeerPublicKey,
  unwrapSessionContentKey,
  type SessionContentKey,
  type SessionKeyPair,
} from "../relay-crypto.js";
import { RemoteScreen, TranscriptLog } from "./remote-view.js";
import { errorMessage } from "./team-messages.js";
import { filterTerminalChunk } from "../../terminal/terminal-stream-filter.js";
import type { TeamSession } from "./team-session.js";

/** Encrypted chunks kept while the key is on its way; older ones are dropped. */
export const KEY_WAIT_CHUNK_LIMIT = 64;
/** Decryptions queued at once; more are dropped (a burst we cannot keep up with). */
export const DECRYPT_QUEUE_LIMIT = 256;

export interface EncryptedChunk {
  seq: number;
  data: string;
}

/** Encrypted chunks in the order they were sent. */
export function bySeq(chunks: readonly EncryptedChunk[]): EncryptedChunk[] {
  return [...chunks].sort((a, b) => a.seq - b.seq);
}

export interface DecryptTarget {
  /** False once the watch was replaced or ended: the output is dropped. */
  isCurrent: () => boolean;
  write: (text: string) => void;
  log: (line: string) => void;
}

/** The key exchange of one encrypted watch. */
export class WatchCrypto {
  /** Ours, made when the owner's key arrives. */
  private ownKeyPair: SessionKeyPair | null = null;
  private ownerPublicKey: string | null = null;
  private sessionKey: SessionContentKey | null = null;
  /** Encrypted chunks received before the key. */
  private early: readonly EncryptedChunk[] = [];
  private queued = 0;
  private chain: Promise<void> = Promise.resolve();

  get keyPair(): SessionKeyPair | null {
    return this.ownKeyPair;
  }

  get peerPublicKeyBase64(): string | null {
    return this.ownerPublicKey;
  }

  get sck(): SessionContentKey | null {
    return this.sessionKey;
  }

  /** The owner offered (a new) public key: our key pair is made again. */
  offerPeer(peerPublicKeyBase64: string): void {
    this.ownerPublicKey = peerPublicKeyBase64;
    this.ownKeyPair = null;
  }

  /** Our key pair is ready: the owner can wrap the session key for it. */
  acceptKeyPair(keyPair: SessionKeyPair): void {
    this.ownKeyPair = keyPair;
  }

  /** The session key arrived: chunks decrypt from now on. */
  acceptKey(sck: SessionContentKey): void {
    this.sessionKey = sck;
  }

  /** The session content key the owner wrapped for our key pair. */
  async unwrap(wrappedKey: string, salt: string): Promise<SessionContentKey> {
    const keyPair = this.ownKeyPair;
    const peerPublicKeyBase64 = this.ownerPublicKey;
    if (!keyPair || !peerPublicKeyBase64) throw new Error("no key exchange in progress");
    const peerKey = await importPeerPublicKey(peerPublicKeyBase64);
    const { kek } = await deriveKeyEncryptionKey(keyPair.privateKey, peerKey, keyPair.publicKeyBase64, peerPublicKeyBase64, salt);
    return unwrapSessionContentKey(wrappedKey, kek);
  }

  /** Keep a chunk until the key arrives. True when the oldest kept one was dropped to make room. */
  holdEarly(chunk: EncryptedChunk): boolean {
    const held = [...this.early, chunk];
    const overflow = held.length > KEY_WAIT_CHUNK_LIMIT;
    this.early = overflow ? held.slice(1) : held;
    return overflow;
  }

  /** The chunks held before the key, in send order; the hold is emptied. */
  takeEarly(): EncryptedChunk[] {
    const early = bySeq(this.early);
    this.early = [];
    return early;
  }

  /** Queue a chunk for decryption behind the ones before it. False when the queue is full. */
  enqueue(data: string, target: DecryptTarget): boolean {
    if (this.queued >= DECRYPT_QUEUE_LIMIT) return false;
    this.queued += 1;
    // Chained so output is written in arrival order.
    this.chain = this.chain.then(() => this.decryptOne(data, target));
    return true;
  }

  /** Zero the session key and drop held chunks. */
  wipe(): void {
    this.sessionKey?.rawBytes.fill(0);
    this.early = [];
  }

  private async decryptOne(data: string, target: DecryptTarget): Promise<void> {
    try {
      if (!this.sessionKey || !target.isCurrent()) return;
      const plain = await decryptData(data, this.sessionKey);
      if (target.isCurrent()) target.write(plain.toString("utf-8"));
    } catch (err) {
      target.log(`team: decrypt failed: ${errorMessage(err)}`);
    } finally {
      this.queued -= 1;
    }
  }
}

/** The session being watched: a terminal for agent sessions, a transcript for observed ones. */
export class TeamWatch {
  readonly sessionId: string;
  readonly screen: RemoteScreen | null;
  readonly transcript: TranscriptLog | null;
  crypto: WatchCrypto | null = null;
  /** Start of an escape sequence the next output chunk completes. */
  private outputCarry = "";

  constructor(session: TeamSession) {
    const observed = session.kind === "observed";
    this.sessionId = session.sessionId;
    this.screen = observed ? null : new RemoteScreen(session.cols, session.rows);
    this.transcript = observed ? new TranscriptLog() : null;
  }

  /** Output safe to draw, judging sequences cut between chunks as a whole. */
  safeOutput(chunk: string): string {
    const { output, carry } = filterTerminalChunk(this.outputCarry, chunk);
    this.outputCarry = carry;
    return output;
  }

  /** The key exchange, started when first needed. */
  ensureCrypto(): WatchCrypto {
    this.crypto ??= new WatchCrypto();
    return this.crypto;
  }

  /** Forget the key exchange (it starts over after a reconnect). */
  resetCrypto(): void {
    this.crypto?.sck?.rawBytes.fill(0);
    this.crypto = null;
  }

  /** Free the screen, the transcript and the session key. */
  dispose(): void {
    this.screen?.dispose();
    this.transcript?.clear();
    this.crypto?.wipe();
  }
}
