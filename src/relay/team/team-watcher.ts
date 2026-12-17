// ---------------------------------------------------------------------------
// The read-only watch side of the Team view connection: which session is
// watched, its output (plain or end-to-end encrypted) and its transcript.
// TeamClient owns the socket and hands the watch messages to this class.
// Nothing here sends input: the watch is output only.
// ---------------------------------------------------------------------------

import { sanitizeObservedTranscriptEvents } from "../../contracts/live-sessions.js";
import { stripDangerousTerminalSequences } from "../../terminal/safe-text.js";
import { displayTranscriptEvent } from "./team-display-text.js";
import type { BrowserToRelayMsg } from "../relay-protocol.js";
import { generateSessionKeyPair } from "../relay-crypto.js";
import { ownerLabel, sessionLabelFor } from "./needs-you.js";
import type { RemoteScreen, TranscriptLog } from "./remote-view.js";
import { boundedText, errorMessage } from "./team-messages.js";
import type { TeamSession } from "./team-session.js";
import { patchWatch, setWatch, teamStore } from "./team-store.js";
import { TeamWatch, type WatchCrypto } from "./team-watch.js";

const OUTPUT_MAX = 4 * 1024 * 1024;

export type WatchMessage = Record<string, unknown>;

export interface TeamWatcherDeps {
  send: (msg: BrowserToRelayMsg) => void;
  connected: () => boolean;
  /** Our viewer id on the relay, once authenticated. */
  viewerId: () => string | null;
  log: (line: string) => void;
}

export class TeamWatcher {
  private watch: TeamWatch | null = null;

  constructor(private readonly deps: TeamWatcherDeps) {}

  /** Watch a session read-only. Replaces any current watch. */
  start(session: TeamSession): { screen: RemoteScreen | null; transcript: TranscriptLog | null } {
    this.end();
    const watch = new TeamWatch(session);
    const connected = this.deps.connected();
    this.watch = watch;
    setWatch({
      sessionId: session.sessionId,
      owner: ownerLabel(session),
      label: sessionLabelFor(session),
      observed: watch.transcript !== null,
      phase: connected ? "joining" : "ended",
      encrypted: false,
      dropped: 0,
    });
    if (connected) this.deps.send({ type: "web_watch_session_readonly", sessionId: session.sessionId });
    return { screen: watch.screen, transcript: watch.transcript };
  }

  /** Stop watching; frees the screen and the session key. */
  end(): void {
    const watch = this.watch;
    if (!watch) return;
    this.watch = null;
    if (this.deps.connected()) this.deps.send({ type: "web_unsubscribe" });
    watch.dispose();
    setWatch(null);
  }

  /** Authenticated again: a watch survives a reconnect, so ask again (the key exchange starts over). */
  rejoin(): void {
    if (!this.watch) return;
    this.watch.resetCrypto();
    patchWatch(this.watch.sessionId, { phase: "joining" });
    this.deps.send({ type: "web_watch_session_readonly", sessionId: this.watch.sessionId });
  }

  /** The socket closed. */
  disconnected(): void {
    if (this.watch) patchWatch(this.watch.sessionId, { phase: "ended" });
  }

  /** The owner resized the watched session. */
  resize(session: TeamSession): void {
    if (this.watch?.sessionId === session.sessionId) this.watch.screen?.resize(session.cols, session.rows);
  }

  onPtyData(msg: WatchMessage): void {
    const watch = this.watchFor(msg.sessionId);
    const data = boundedText(msg.data, OUTPUT_MAX);
    if (!watch?.screen || !data) return;
    this.writeOutput(watch, Buffer.from(data, "base64").toString("utf-8"));
  }

  onTranscript(msg: WatchMessage): void {
    const watch = this.watchFor(msg.sessionId);
    if (!watch?.transcript) return;
    watch.transcript.add(sanitizeObservedTranscriptEvents(msg.events).map(displayTranscriptEvent));
    patchWatch(watch.sessionId, { phase: "live" });
  }

  onSessionEnded(msg: WatchMessage): void {
    const watch = this.watchFor(msg.sessionId);
    if (watch) patchWatch(watch.sessionId, { phase: "ended" });
  }

  /** The owner's CLI offered its key: answer with ours so it can wrap the session key for us. */
  async onSessionPublicKey(msg: WatchMessage): Promise<void> {
    const watch = this.watchFor(msg.sessionId);
    const peer = boundedText(msg.publicKey, 1024);
    if (!watch || !peer || !this.deps.viewerId() || watch.crypto?.peerPublicKeyBase64 === peer) return;
    patchWatch(watch.sessionId, { encrypted: true, phase: "waiting_key" });
    // Set up at once, so output arriving while the key pair is made is kept.
    const crypto = watch.ensureCrypto();
    crypto.offerPeer(peer);
    const keyPair = await generateSessionKeyPair().catch((err: unknown) => {
      this.deps.log(`team: key generation failed: ${errorMessage(err)}`);
      return null;
    });
    const viewerId = this.deps.viewerId();
    if (!keyPair || !viewerId || this.watch !== watch || watch.crypto !== crypto || crypto.peerPublicKeyBase64 !== peer) return;
    crypto.acceptKeyPair(keyPair);
    this.deps.send({ type: "web_viewer_public_key", sessionId: watch.sessionId, viewerId, publicKey: keyPair.publicKeyBase64 });
  }

  /** The session key, wrapped for our key pair: unwrap it and decrypt what waited for it. */
  async onWrappedKey(msg: WatchMessage): Promise<void> {
    const watch = this.watchFor(msg.sessionId);
    const crypto = watch?.crypto;
    const wrapped = boundedText(msg.wrappedKey, 4096);
    const salt = boundedText(msg.salt, 1024);
    const forUs = msg.viewerId === this.deps.viewerId();
    if (!watch || !crypto?.keyPair || !crypto.peerPublicKeyBase64 || !forUs || !wrapped || !salt) return;
    const sck = await crypto.unwrap(wrapped, salt).catch((err: unknown) => {
      this.deps.log(`team: unwrapping the session key failed: ${errorMessage(err)}`);
      return null;
    });
    if (!sck) return;
    if (this.watch !== watch || watch.crypto !== crypto) {
      sck.rawBytes.fill(0);
      return;
    }
    crypto.acceptKey(sck);
    crypto.takeEarly().forEach((chunk) => this.queueDecrypt(watch, crypto, chunk.data));
    patchWatch(watch.sessionId, { phase: "live" });
  }

  onEncryptedData(msg: WatchMessage): void {
    const watch = this.watchFor(msg.sessionId);
    const data = boundedText(msg.data, OUTPUT_MAX);
    if (!watch?.screen || !data) return;
    const crypto = watch.ensureCrypto();
    if (crypto.sck) {
      this.queueDecrypt(watch, crypto, data);
      return;
    }
    // The key is not here yet (or never will be): keep a few chunks, drop the rest.
    if (teamStore.getState().watch?.phase !== "waiting_key") patchWatch(watch.sessionId, { encrypted: true, phase: "waiting_key" });
    const seq = typeof msg.seq === "number" ? msg.seq : 0;
    if (crypto.holdEarly({ seq, data })) this.countDropped(watch);
  }

  private watchFor(sessionId: unknown): TeamWatch | null {
    return this.watch && this.watch.sessionId === sessionId ? this.watch : null;
  }

  private writeOutput(watch: TeamWatch, text: string): void {
    if (!watch.screen) return;
    const ok = watch.screen.write(stripDangerousTerminalSequences(text));
    patchWatch(watch.sessionId, ok ? { phase: "live" } : { dropped: watch.screen.dropped });
  }

  /** A chunk that never reached the screen (no key yet, or the decrypt queue is full). */
  private countDropped(watch: TeamWatch): void {
    if (watch.screen) patchWatch(watch.sessionId, { dropped: watch.screen.countDropped() });
  }

  private queueDecrypt(watch: TeamWatch, crypto: WatchCrypto, data: string): void {
    const queued = crypto.enqueue(data, {
      isCurrent: () => this.watch === watch,
      write: (text) => this.writeOutput(watch, text),
      log: this.deps.log,
    });
    if (!queued) this.countDropped(watch);
  }
}
