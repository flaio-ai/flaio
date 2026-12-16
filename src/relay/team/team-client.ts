// ---------------------------------------------------------------------------
// Team view connection (TUI): a second, browser-like socket to the relay.
//
// The CLI's own socket (cli_auth) carries its sessions. Seeing teammates'
// sessions is what a browser does, so the Team view authenticates with
// web_auth (the same account token) and speaks the browser messages the relay
// already checks: web_subscribe_workspace (membership, session.viewTeam),
// web_answer_attention (owner-only approvals), web_watch_session_readonly
// (output only; the relay refuses input from it). Nothing here can type into
// anyone's terminal: this socket never sends input, resize or close.
//
// End-to-end encrypted sessions: like the web viewer, the watch offers an
// ECDH key for itself and the owner's CLI wraps the session key for it.
// ---------------------------------------------------------------------------

import WebSocket from "ws";
import {
  sanitizeAttentionResolutions,
  sanitizeObservedTranscriptEvents,
  type AttentionAnswer,
} from "../../contracts/live-sessions.js";
import type { BrowserToRelayMsg } from "../relay-protocol.js";
import {
  decryptData,
  deriveKeyEncryptionKey,
  generateSessionKeyPair,
  importPeerPublicKey,
  unwrapSessionContentKey,
  type SessionContentKey,
  type SessionKeyPair,
} from "../relay-crypto.js";
import { describeAnswer, needsYouKey, ownerLabel, sessionLabelFor, type NeedsYouItem } from "./needs-you.js";
import { RemoteScreen, TranscriptLog } from "./remote-view.js";
import { sanitizeTeamSession, sanitizeTeamSessions, TEAM_SESSION_LIMIT, type TeamSession } from "./team-session.js";
import {
  applyTeamUpdate,
  patchWatch,
  recordAnswered,
  setPendingAnswer,
  setTeamSessions,
  setWatch,
  teamStore,
} from "./team-store.js";

/** Encrypted chunks kept while the key is on its way; older ones are dropped. */
export const KEY_WAIT_CHUNK_LIMIT = 64;
/** Decryptions queued at once; more are dropped (a burst we cannot keep up with). */
export const DECRYPT_QUEUE_LIMIT = 256;
/** How long an answer waits for relay_answer_attention_result. */
export const ANSWER_TIMEOUT_MS = 15_000;
const RECONNECT_MAX_MS = 30_000;

export interface TeamWorkspace {
  id: string;
  name: string;
}

export interface TeamClientDeps {
  relayUrl: () => string;
  /** A usable access token (renewed when about to expire), or null when signed out. */
  getToken: () => Promise<string | null>;
  /** Renew after the relay refused the token; null when that is not possible. */
  refreshToken: () => Promise<string | null>;
  /** The workspace to show (`flaio workspace current`), or null when signed out. */
  workspace: () => TeamWorkspace | null;
  log?: (line: string) => void;
  now?: () => number;
  reconnectBaseMs?: number;
}

interface WatchCrypto {
  /** Ours, made when the owner's key arrives. */
  keyPair: SessionKeyPair | null;
  peerPublicKeyBase64: string | null;
  sck: SessionContentKey | null;
  /** Encrypted chunks received before the key, by seq. */
  early: { seq: number; data: string }[];
  queued: number;
  chain: Promise<void>;
}

interface ActiveWatch {
  sessionId: string;
  screen: RemoteScreen | null;
  transcript: TranscriptLog | null;
  crypto: WatchCrypto | null;
}

const ANSWER_ERRORS: Record<string, string> = {
  not_allowed: "not allowed: only the owner can approve",
  unknown_request: "already answered",
  answered_local: "already answered in the terminal",
  session_gone: "the session ended",
  cli_offline: "the owner's CLI is offline",
  invalid_answer: "that answer does not fit the question",
  lookup_failed: "could not check access, try again",
  offline: "not connected to the relay",
  timeout: "no reply from the relay",
};

export function describeAnswerError(code: string): string {
  return ANSWER_ERRORS[code] ?? code;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown, max = 4096): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
}

export class TeamClient {
  private ws: WebSocket | null = null;
  private running = false;
  private viewerId: string | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private refreshedOnce = false;
  private subscribedWorkspace: string | null = null;
  private watch: ActiveWatch | null = null;
  private readonly answerTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Items answered from here, waiting for the relay's reply (for the "answered" record). */
  private readonly inFlight = new Map<string, { item: NeedsYouItem; answer: AttentionAnswer }>();
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(private readonly deps: TeamClientDeps) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => {});
  }

  get connected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN && this.viewerId !== null;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.connect();
  }

  stop(): void {
    this.running = false;
    this.clearReconnect();
    this.endWatch();
    for (const timer of this.answerTimers.values()) clearTimeout(timer);
    this.answerTimers.clear();
    this.inFlight.clear();
    this.closeSocket();
    teamStore.setState({ status: "off", sessions: [], pending: {} });
  }

  /** Workspace changed (`flaio workspace use`): subscribe to the new one. */
  refreshWorkspace(): void {
    if (!this.connected) return;
    this.subscribe();
  }

  // ---- answers -----------------------------------------------------------------

  /** Answer a teammate's (or your other machine's) item through the relay. */
  answer(item: NeedsYouItem, answer: AttentionAnswer): void {
    const key = needsYouKey(item.sessionId, item.requestId);
    if (!this.connected) {
      setPendingAnswer(key, { state: "failed", error: describeAnswerError("offline") });
      return;
    }
    setPendingAnswer(key, { state: "sending" });
    this.inFlight.set(key, { item, answer });
    this.send({ type: "web_answer_attention", sessionId: item.sessionId, requestId: item.requestId, answer });
    const previous = this.answerTimers.get(key);
    if (previous) clearTimeout(previous);
    this.answerTimers.set(
      key,
      setTimeout(() => {
        this.answerTimers.delete(key);
        if (!this.inFlight.delete(key)) return;
        setPendingAnswer(key, { state: "failed", error: describeAnswerError("timeout") });
      }, ANSWER_TIMEOUT_MS),
    );
  }

  // ---- read-only watch -----------------------------------------------------------

  /** Watch a session read-only. Replaces any current watch. */
  startWatch(session: TeamSession): { screen: RemoteScreen | null; transcript: TranscriptLog | null } {
    this.endWatch();
    const observed = session.kind === "observed";
    const watch: ActiveWatch = {
      sessionId: session.sessionId,
      screen: observed ? null : new RemoteScreen(session.cols, session.rows),
      transcript: observed ? new TranscriptLog() : null,
      crypto: null,
    };
    this.watch = watch;
    setWatch({
      sessionId: session.sessionId,
      owner: ownerLabel(session),
      label: sessionLabelFor(session),
      observed,
      phase: this.connected ? "joining" : "ended",
      encrypted: false,
      dropped: 0,
    });
    if (this.connected) this.send({ type: "web_watch_session_readonly", sessionId: session.sessionId });
    return { screen: watch.screen, transcript: watch.transcript };
  }

  /** Stop watching; frees the screen and the session key. */
  endWatch(): void {
    const watch = this.watch;
    if (!watch) return;
    this.watch = null;
    if (this.connected) this.send({ type: "web_unsubscribe" });
    watch.screen?.dispose();
    watch.transcript?.clear();
    if (watch.crypto?.sck) watch.crypto.sck.rawBytes.fill(0);
    if (watch.crypto) watch.crypto.early = [];
    setWatch(null);
  }

  // ---- socket ------------------------------------------------------------------

  private async connect(): Promise<void> {
    if (!this.running) return;
    const workspace = this.deps.workspace();
    let token: string | null = null;
    try {
      token = await this.deps.getToken();
    } catch (err) {
      this.log(`team: token lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!this.running) return;
    if (!token || !workspace) {
      teamStore.setState({ status: "off", error: token ? null : "Not signed in: run `flaio login`" });
      return;
    }
    teamStore.setState({ status: "connecting", workspaceId: workspace.id, workspaceName: workspace.name });

    let ws: WebSocket;
    try {
      ws = new WebSocket(this.deps.relayUrl());
    } catch (err) {
      this.fail(`Cannot reach the relay: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    this.ws = ws;
    ws.on("open", () => this.sendOn(ws, { type: "web_auth", token: token as string }));
    ws.on("message", (raw) => {
      if (this.ws !== ws) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString());
      } catch {
        this.log("team: invalid JSON from relay");
        return;
      }
      try {
        this.handle(parsed);
      } catch (err) {
        this.log(`team: message handling failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    ws.on("close", () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.viewerId = null;
      this.subscribedWorkspace = null;
      if (this.watch) patchWatch(this.watch.sessionId, { phase: "ended" });
      if (this.running) {
        teamStore.setState({ status: "connecting" });
        this.scheduleReconnect();
      }
    });
    ws.on("error", (err) => {
      this.log(`team: socket error: ${err.message}`);
      teamStore.setState({ error: `Relay connection: ${err.message}` });
    });
  }

  private fail(message: string): void {
    teamStore.setState({ status: "error", error: message });
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (!this.running || this.reconnectTimer) return;
    const base = this.deps.reconnectBaseMs ?? 1000;
    const delay = Math.min(RECONNECT_MAX_MS, base * 2 ** Math.min(this.reconnectAttempt, 5));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private closeSocket(): void {
    const ws = this.ws;
    this.ws = null;
    this.viewerId = null;
    this.subscribedWorkspace = null;
    if (!ws) return;
    ws.removeAllListeners();
    ws.on("error", () => {});
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close(1000);
  }

  private send(msg: BrowserToRelayMsg): void {
    if (this.ws) this.sendOn(this.ws, msg);
  }

  private sendOn(ws: WebSocket, msg: BrowserToRelayMsg): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(msg));
    } catch (err) {
      this.log(`team: send failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private subscribe(): void {
    const workspace = this.deps.workspace();
    if (!workspace) return;
    if (this.subscribedWorkspace && this.subscribedWorkspace !== workspace.id) {
      this.send({ type: "web_unsubscribe_workspace", workspaceId: this.subscribedWorkspace });
      setTeamSessions([]);
    }
    this.subscribedWorkspace = workspace.id;
    teamStore.setState({ workspaceId: workspace.id, workspaceName: workspace.name });
    this.send({ type: "web_subscribe_workspace", workspaceId: workspace.id });
  }

  // ---- incoming ------------------------------------------------------------------

  private handle(msg: unknown): void {
    if (!isRecord(msg) || typeof msg.type !== "string") return;
    switch (msg.type) {
      case "relay_web_auth_ok": {
        const viewerId = str(msg.viewerId, 128);
        if (!viewerId) return;
        this.viewerId = viewerId;
        this.reconnectAttempt = 0;
        this.refreshedOnce = false;
        teamStore.setState({ status: "live", error: null, myUid: str(msg.uid, 128) });
        this.subscribe();
        // A watch survives a reconnect: ask again (the key exchange starts over).
        if (this.watch) {
          if (this.watch.crypto?.sck) this.watch.crypto.sck.rawBytes.fill(0);
          this.watch.crypto = null;
          patchWatch(this.watch.sessionId, { phase: "joining" });
          this.send({ type: "web_watch_session_readonly", sessionId: this.watch.sessionId });
        }
        return;
      }
      case "relay_web_auth_fail":
        void this.onAuthFail(typeof msg.reason === "string" ? msg.reason : "");
        return;
      case "relay_ping":
        this.send({ type: "web_pong" });
        return;
      case "relay_workspace_sessions": {
        if (msg.workspaceId !== this.subscribedWorkspace) return;
        if (typeof msg.error === "string" && msg.error) {
          setTeamSessions([]);
          teamStore.setState({ error: describeStreamError(msg.error) });
          return;
        }
        setTeamSessions(sanitizeTeamSessions(msg.sessions));
        teamStore.setState({ error: null });
        return;
      }
      case "relay_workspace_session_update": {
        if (msg.workspaceId !== this.subscribedWorkspace || !isRecord(msg.update)) return;
        const resolved = sanitizeAttentionResolutions(msg.resolved);
        if (msg.update.op === "upsert") {
          const session = sanitizeTeamSession(msg.update.session);
          if (!session) return;
          applyTeamUpdate({ op: "upsert", session }, resolved, TEAM_SESSION_LIMIT, this.now());
          if (this.watch?.sessionId === session.sessionId && this.watch.screen) {
            this.watch.screen.resize(session.cols, session.rows);
          }
        } else if (msg.update.op === "remove") {
          const sessionId = str(msg.update.sessionId, 128);
          if (!sessionId) return;
          applyTeamUpdate({ op: "remove", sessionId }, resolved, TEAM_SESSION_LIMIT, this.now());
        }
        return;
      }
      case "relay_answer_attention_result":
        this.onAnswerResult(msg);
        return;
      case "relay_session_public_key":
        void this.onSessionPublicKey(msg);
        return;
      case "relay_wrapped_key":
        void this.onWrappedKey(msg);
        return;
      case "relay_pty_data": {
        const watch = this.watchFor(msg.sessionId);
        const data = str(msg.data, 4 * 1024 * 1024);
        if (!watch?.screen || !data) return;
        this.writeOutput(watch, Buffer.from(data, "base64").toString("utf-8"));
        return;
      }
      case "relay_encrypted_pty_data":
        this.onEncryptedData(msg);
        return;
      case "relay_session_transcript": {
        const watch = this.watchFor(msg.sessionId);
        if (!watch?.transcript) return;
        watch.transcript.add(sanitizeObservedTranscriptEvents(msg.events));
        patchWatch(watch.sessionId, { phase: "live" });
        return;
      }
      case "relay_session_ended": {
        const watch = this.watchFor(msg.sessionId);
        if (watch) patchWatch(watch.sessionId, { phase: "ended" });
        return;
      }
      default:
        return;
    }
  }

  private async onAuthFail(reason: string): Promise<void> {
    this.closeSocket();
    if (reason === "token_expired" && !this.refreshedOnce) {
      this.refreshedOnce = true;
      const token = await this.deps.refreshToken().catch(() => null);
      if (token && this.running) {
        void this.connect();
        return;
      }
    }
    teamStore.setState({ status: "error", error: "Sign-in expired: Ctrl+L or `flaio login`" });
    this.scheduleReconnect();
  }

  private onAnswerResult(msg: Record<string, unknown>): void {
    const sessionId = str(msg.sessionId, 128);
    const requestId = str(msg.requestId, 128);
    if (!sessionId || !requestId) return;
    const key = needsYouKey(sessionId, requestId);
    const timer = this.answerTimers.get(key);
    if (timer) clearTimeout(timer);
    this.answerTimers.delete(key);
    const sent = this.inFlight.get(key);
    this.inFlight.delete(key);
    if (msg.ok === true) {
      setPendingAnswer(key, null);
      if (sent) {
        recordAnswered({
          key,
          sessionLabel: sent.item.sessionLabel,
          owner: sent.item.owner,
          question: sent.item.attention.text,
          answer: describeAnswer(sent.answer),
          by: "you",
          at: this.now(),
        });
      }
      return;
    }
    const error = typeof msg.error === "string" && msg.error ? msg.error : "failed";
    setPendingAnswer(key, { state: "failed", error: describeAnswerError(error) });
  }

  private watchFor(sessionId: unknown): ActiveWatch | null {
    return this.watch && this.watch.sessionId === sessionId ? this.watch : null;
  }

  private writeOutput(watch: ActiveWatch, text: string): void {
    if (!watch.screen) return;
    const ok = watch.screen.write(text);
    patchWatch(watch.sessionId, ok ? { phase: "live" } : { dropped: watch.screen.dropped });
  }

  private async onSessionPublicKey(msg: Record<string, unknown>): Promise<void> {
    const watch = this.watchFor(msg.sessionId);
    const peer = str(msg.publicKey, 1024);
    if (!watch || !peer || !this.viewerId || watch.crypto?.peerPublicKeyBase64 === peer) return;
    patchWatch(watch.sessionId, { encrypted: true, phase: "waiting_key" });
    // Set up at once, so output arriving while the key pair is made is kept.
    const crypto = this.cryptoFor(watch);
    crypto.peerPublicKeyBase64 = peer;
    crypto.keyPair = null;
    try {
      const keyPair = await generateSessionKeyPair();
      if (this.watch !== watch || watch.crypto !== crypto || crypto.peerPublicKeyBase64 !== peer) return;
      crypto.keyPair = keyPair;
      this.send({ type: "web_viewer_public_key", sessionId: watch.sessionId, viewerId: this.viewerId, publicKey: keyPair.publicKeyBase64 });
    } catch (err) {
      this.log(`team: key generation failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async onWrappedKey(msg: Record<string, unknown>): Promise<void> {
    const watch = this.watchFor(msg.sessionId);
    const crypto = watch?.crypto;
    const wrapped = str(msg.wrappedKey, 4096);
    const salt = str(msg.salt, 1024);
    if (!watch || !crypto?.keyPair || !crypto.peerPublicKeyBase64 || msg.viewerId !== this.viewerId || !wrapped || !salt) return;
    const keyPair = crypto.keyPair;
    const peerPublicKeyBase64 = crypto.peerPublicKeyBase64;
    try {
      const peerKey = await importPeerPublicKey(peerPublicKeyBase64);
      const { kek } = await deriveKeyEncryptionKey(keyPair.privateKey, peerKey, keyPair.publicKeyBase64, peerPublicKeyBase64, salt);
      const sck = await unwrapSessionContentKey(wrapped, kek);
      if (this.watch !== watch || watch.crypto !== crypto) {
        sck.rawBytes.fill(0);
        return;
      }
      crypto.sck = sck;
      const early = crypto.early.sort((a, b) => a.seq - b.seq);
      crypto.early = [];
      for (const chunk of early) this.queueDecrypt(watch, crypto, chunk.data);
      patchWatch(watch.sessionId, { phase: "live" });
    } catch (err) {
      this.log(`team: unwrapping the session key failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private onEncryptedData(msg: Record<string, unknown>): void {
    const watch = this.watchFor(msg.sessionId);
    const data = str(msg.data, 4 * 1024 * 1024);
    if (!watch?.screen || !data) return;
    const seq = typeof msg.seq === "number" ? msg.seq : 0;
    const crypto = this.cryptoFor(watch);
    if (!crypto.sck) {
      // The key is not here yet (or never will be): keep a few chunks, drop the rest.
      if (teamStore.getState().watch?.phase !== "waiting_key") patchWatch(watch.sessionId, { encrypted: true, phase: "waiting_key" });
      crypto.early.push({ seq, data });
      if (crypto.early.length > KEY_WAIT_CHUNK_LIMIT) {
        crypto.early.shift();
        watch.screen.dropped += 1;
        patchWatch(watch.sessionId, { dropped: watch.screen.dropped });
      }
      return;
    }
    this.queueDecrypt(watch, crypto, data);
  }

  private cryptoFor(watch: ActiveWatch): WatchCrypto {
    watch.crypto ??= { keyPair: null, peerPublicKeyBase64: null, sck: null, early: [], queued: 0, chain: Promise.resolve() };
    return watch.crypto;
  }

  private queueDecrypt(watch: ActiveWatch, crypto: WatchCrypto, data: string): void {
    if (crypto.queued >= DECRYPT_QUEUE_LIMIT) {
      if (watch.screen) {
        watch.screen.dropped += 1;
        patchWatch(watch.sessionId, { dropped: watch.screen.dropped });
      }
      return;
    }
    crypto.queued += 1;
    // Chained so output is written in arrival order.
    crypto.chain = crypto.chain.then(async () => {
      try {
        if (!crypto.sck || this.watch !== watch) return;
        const plain = await decryptData(data, crypto.sck);
        if (this.watch === watch) this.writeOutput(watch, plain.toString("utf-8"));
      } catch (err) {
        this.log(`team: decrypt failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        crypto.queued -= 1;
      }
    });
  }
}

function describeStreamError(code: string): string {
  switch (code) {
    case "not_member":
      return "You are not a member of this workspace (flaio workspace use …)";
    case "lookup_failed":
      return "Could not check your membership; retrying on reconnect";
    case "too_many_subscriptions":
      return "Too many workspace streams open";
    case "invalid_workspace":
      return "This workspace id is not valid";
    default:
      return `Workspace stream refused (${code})`;
  }
}
