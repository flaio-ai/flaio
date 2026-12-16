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
import { sanitizeAttentionResolutions, type AttentionAnswer } from "../../contracts/live-sessions.js";
import type { BrowserToRelayMsg } from "../relay-protocol.js";
import type { NeedsYouItem } from "./needs-you.js";
import { TeamAnswers } from "./team-answers.js";
import type { RemoteScreen, TranscriptLog } from "./remote-view.js";
import {
  boundedText,
  describeStreamError,
  errorMessage,
  isRecord,
  parseRelayFrame,
  reconnectDelay,
} from "./team-messages.js";
import { sanitizeTeamSession, sanitizeTeamSessions, TEAM_SESSION_LIMIT, type TeamSession } from "./team-session.js";
import { applyTeamUpdate, setTeamSessions, teamStore } from "./team-store.js";
import { TeamWatcher } from "./team-watcher.js";

export { describeAnswerError } from "./team-messages.js";
export { ANSWER_TIMEOUT_MS } from "./team-answers.js";
export { DECRYPT_QUEUE_LIMIT, KEY_WAIT_CHUNK_LIMIT } from "./team-watch.js";

const ID_MAX = 128;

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

type RelayMessage = Record<string, unknown> & { type: string };

function openSocket(url: string): { ws: WebSocket } | { error: string } {
  try {
    return { ws: new WebSocket(url) };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

export class TeamClient {
  private ws: WebSocket | null = null;
  private running = false;
  private viewerId: string | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private refreshedOnce = false;
  private subscribedWorkspace: string | null = null;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  private readonly watcher: TeamWatcher;
  private readonly answers: TeamAnswers;

  constructor(private readonly deps: TeamClientDeps) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => {});
    this.watcher = new TeamWatcher({
      send: (msg) => this.send(msg),
      connected: () => this.connected,
      viewerId: () => this.viewerId,
      log: this.log,
    });
    this.answers = new TeamAnswers({ send: (msg) => this.send(msg), connected: () => this.connected, now: this.now });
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
    this.answers.clear();
    this.closeSocket();
    teamStore.setState({ status: "off", sessions: [], pending: {} });
  }

  /** Workspace changed (`flaio workspace use`): subscribe to the new one. */
  refreshWorkspace(): void {
    if (!this.connected) return;
    this.subscribe();
  }

  /** Answer a teammate's (or your other machine's) item through the relay. */
  answer(item: NeedsYouItem, answer: AttentionAnswer): void {
    this.answers.send(item, answer);
  }

  // ---- read-only watch -----------------------------------------------------------

  /** Watch a session read-only. Replaces any current watch. */
  startWatch(session: TeamSession): { screen: RemoteScreen | null; transcript: TranscriptLog | null } {
    return this.watcher.start(session);
  }

  /** Stop watching; frees the screen and the session key. */
  endWatch(): void {
    this.watcher.end();
  }

  // ---- socket ------------------------------------------------------------------

  private async connect(): Promise<void> {
    if (!this.running) return;
    const workspace = this.deps.workspace();
    const token = await Promise.resolve()
      .then(() => this.deps.getToken())
      .catch((err: unknown) => {
        this.log(`team: token lookup failed: ${errorMessage(err)}`);
        return null;
      });
    if (!this.running) return;
    if (!token || !workspace) {
      teamStore.setState({ status: "off", error: token ? null : "Not signed in: run `flaio login`" });
      return;
    }
    teamStore.setState({ status: "connecting", workspaceId: workspace.id, workspaceName: workspace.name });
    const opened = openSocket(this.deps.relayUrl());
    if ("error" in opened) {
      this.fail(`Cannot reach the relay: ${opened.error}`);
      return;
    }
    this.listen(opened.ws, token);
  }

  private listen(ws: WebSocket, token: string): void {
    this.ws = ws;
    ws.on("open", () => this.sendOn(ws, { type: "web_auth", token }));
    ws.on("message", (raw) => {
      if (this.ws === ws) this.receive(raw.toString());
    });
    ws.on("close", () => {
      if (this.ws === ws) this.onClose();
    });
    ws.on("error", (err) => {
      this.log(`team: socket error: ${err.message}`);
      teamStore.setState({ error: `Relay connection: ${err.message}` });
    });
  }

  private receive(raw: string): void {
    const frame = parseRelayFrame(raw);
    if (!frame) {
      this.log("team: invalid JSON from relay");
      return;
    }
    try {
      this.handle(frame.message);
    } catch (err) {
      this.log(`team: message handling failed: ${errorMessage(err)}`);
    }
  }

  private onClose(): void {
    this.ws = null;
    this.viewerId = null;
    this.subscribedWorkspace = null;
    this.watcher.disconnected();
    if (!this.running) return;
    teamStore.setState({ status: "connecting" });
    this.scheduleReconnect();
  }

  private fail(message: string): void {
    teamStore.setState({ status: "error", error: message });
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (!this.running || this.reconnectTimer) return;
    const delay = reconnectDelay(this.reconnectAttempt, this.deps.reconnectBaseMs ?? 1000);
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
      this.log(`team: send failed: ${errorMessage(err)}`);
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
    if (!isRecord(msg) || typeof msg.type !== "string" || !Object.hasOwn(this.handlers, msg.type)) return;
    this.handlers[msg.type]?.(msg as RelayMessage);
  }

  private readonly handlers: Partial<Record<string, (msg: RelayMessage) => void>> = {
    relay_web_auth_ok: (msg) => this.onAuthOk(msg),
    relay_web_auth_fail: (msg) => void this.onAuthFail(typeof msg.reason === "string" ? msg.reason : ""),
    relay_ping: () => this.send({ type: "web_pong" }),
    relay_workspace_sessions: (msg) => this.onWorkspaceSessions(msg),
    relay_workspace_session_update: (msg) => this.onWorkspaceSessionUpdate(msg),
    relay_answer_attention_result: (msg) => this.answers.onResult(msg),
    relay_session_public_key: (msg) => void this.watcher.onSessionPublicKey(msg),
    relay_wrapped_key: (msg) => void this.watcher.onWrappedKey(msg),
    relay_pty_data: (msg) => this.watcher.onPtyData(msg),
    relay_encrypted_pty_data: (msg) => this.watcher.onEncryptedData(msg),
    relay_session_transcript: (msg) => this.watcher.onTranscript(msg),
    relay_session_ended: (msg) => this.watcher.onSessionEnded(msg),
  };

  private onAuthOk(msg: RelayMessage): void {
    const viewerId = boundedText(msg.viewerId, ID_MAX);
    if (!viewerId) return;
    this.viewerId = viewerId;
    this.reconnectAttempt = 0;
    this.refreshedOnce = false;
    teamStore.setState({ status: "live", error: null, myUid: boundedText(msg.uid, ID_MAX) });
    this.subscribe();
    this.watcher.rejoin();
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

  private onWorkspaceSessions(msg: RelayMessage): void {
    if (msg.workspaceId !== this.subscribedWorkspace) return;
    if (typeof msg.error === "string" && msg.error) {
      setTeamSessions([]);
      teamStore.setState({ error: describeStreamError(msg.error) });
      return;
    }
    setTeamSessions(sanitizeTeamSessions(msg.sessions));
    teamStore.setState({ error: null });
  }

  private onWorkspaceSessionUpdate(msg: RelayMessage): void {
    if (msg.workspaceId !== this.subscribedWorkspace || !isRecord(msg.update)) return;
    const resolved = sanitizeAttentionResolutions(msg.resolved);
    if (msg.update.op === "upsert") {
      const session = sanitizeTeamSession(msg.update.session);
      if (!session) return;
      applyTeamUpdate({ op: "upsert", session }, resolved, TEAM_SESSION_LIMIT, this.now());
      this.watcher.resize(session);
      return;
    }
    if (msg.update.op !== "remove") return;
    const sessionId = boundedText(msg.update.sessionId, ID_MAX);
    if (!sessionId) return;
    applyTeamUpdate({ op: "remove", sessionId }, resolved, TEAM_SESSION_LIMIT, this.now());
  }

}
