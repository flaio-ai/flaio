import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  PING_INTERVAL_MS,
  PONG_TIMEOUT_MS,
  type CliToRelayMsg,
  type RelayToCliMsg,
  type RelayStartPlanningMsg,
  type RelayStartInteractivePlanningMsg,
  type RelayStartImplementationMsg,
  type RelayRequestChangesMsg,
  type RelayRunJobMsg,
  type RelayCancelJobMsg,
} from "./relay-protocol.js";
import { ticketTracker } from "./ticket-tracker.js";
import { createWorktree, autoSaveAllWorktrees, pruneStaleEntries } from "./worktree-manager.js";
import { relayEndpoint } from "./endpoints.js";
import {
  setRelayConnectionStatus,
  setRelayNeedsLogin,
  setSessionEncryptionStatus,
  updateViewerCount,
  clearViewerCounts,
  setSessionOrgSettings,
  getSessionOrgSettings,
  setWorktreeDefaults,
} from "./relay-store.js";
import { refreshAuthTokenDetailed, getTokenExpiry, getCurrentUid } from "./relay-auth.js";
import { appStore, getSessionInstance } from "../store/app-store.js";
import type { AgentSession } from "../agents/agent-session.js";
import { chunkSnapshot } from "../terminal/terminal-snapshot.js";
import { createPtyOutbox, type PtyOutbox } from "./encrypted-outbox.js";
import { createReplayCoalescer } from "./replay-coalescer.js";
import { settingsStore } from "../store/settings-store.js";
import { getAllDrivers, getDriver } from "../agents/agent-registry.js";
import { JobRunner } from "./jobs/job-runner.js";
import { flaioTicketGit } from "./jobs/ticket-git.js";
import { createJobSession } from "./jobs/job-session.js";
import { createBoardTicketDesk } from "./board-ticket-wiring.js";
import type { BoardTicketDesk } from "../orchestrator/board-tickets/desk.js";
import { isOrchestratorRunning, watchOrchestratorRunning } from "../orchestrator/board-tickets/running.js";
import { buildRunnerRegisterMsg } from "./runner-info.js";
import { machineLabel } from "./machine-label.js";
import { registrationWorkspaceId } from "../account/workspace-selection.js";
import { flushSessionSummaries, markSessionOutcome, startSessionSummaries } from "./session-summary.js";
import { waitForSocketDrain } from "./socket-drain.js";
import { lineageKey, sessionLineage, type LineageSession } from "./session-lineage.js";
import { cleanupTickets, DAY_MS } from "./ticket-cleanup.js";
import type { McpSpawnConfigProvider, TicketWorkspaceWriter } from "./jobs/job-seams.js";
import {
  mapStartImplementation,
  mapStartInteractivePlanning,
  mapStartPlanning,
} from "./jobs/legacy-mapper.js";
import {
  generateSessionKeyPair,
  generateSessionContentKey,
  importPeerPublicKey,
  deriveKeyEncryptionKey,
  encryptData,
  decryptData,
  type SessionKeyPair,
  type SessionContentKey,
} from "./relay-crypto.js";

import { makeDebugLog } from "../connectors/debug.js";
import { RelayToCliMsgSchema } from "./relay-message-schemas.js";
import { RelaySessionIds, retryRefusedRegistration, toLocalSessionIds, toRelaySessionIds } from "./relay-session-ids.js";
import { sessionMetadataMessage } from "./session-metadata-message.js";
import { rotateKeysAwayFromTeammates } from "./team-sharing-rotation.js";
import { RateLimiter } from "./rate-limiter.js";
import { createRelayLiveWork, teamSharingClaim, webAnswerDeps, workspaceClaim } from "./relay-live-wiring.js";
import { mayShareKeyWith, ViewerAccess } from "./viewer-access.js";
import { recordViewerKey, wrapForCurrentKey, type ViewerKeyState } from "./session-rekey.js";
import { applyWebAnswer } from "./web-answer.js";
import { createBackpressureResync, isBackedUp } from "./backpressure-resync.js";
import { teamMemory } from "../memory/index.js";
import { servableTools } from "../mcp/tool-registry.js";
import { sessionMetadataStore } from "../agents/session-metadata.js";
import { trackCliEvent, startTransaction } from "../analytics/index.js";
import * as Sentry from "@sentry/node";
import type { Span } from "@sentry/node";

const debugLog = makeDebugLog("relay");

// ---------------------------------------------------------------------------
// Per-session tracking
// ---------------------------------------------------------------------------

function samplePtyTelemetry(sessionId: string, dataLenBytes: number, encryptMs: number): void {
  if (Math.random() >= 0.01) return;
  trackCliEvent("cli_pty_data_sent", {
    sessionId,
    dataLenBytes,
    encrypted: true,
    encryptMs: Math.round(encryptMs * 100) / 100,
  });
}

function snapshotOf(session: AgentSession | null): string | null {
  if (!session) return null;
  try {
    return session.getReplaySnapshot();
  } catch (err) {
    debugLog(`relay: terminal snapshot failed, replaying raw output: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

interface TrackedSession {
  sessionId: string;
  rawDataUnsub: (() => void) | null;
  statusUnsub: (() => void) | null;
  /** ECDH key pair for this session (null when E2E disabled) */
  keyPair: SessionKeyPair | null;
  /** Session Content Key — encrypts all PTY data (null when E2E disabled) */
  sck: SessionContentKey | null;
  /** Per-viewer KEK state */
  viewerKeys: Map<string, ViewerKeyState>;
  /** The current SCK was ever given to a read-only viewer: turning terminal sharing off rotates it. */
  keyGivenToReadonly: boolean;
  /** Monotonic sequence counter for encrypted PTY data ordering */
  encryptSeq: number;
  outbox: PtyOutbox;
  /** Throttle timer for metadata sends */
  metadataTimer: ReturnType<typeof setTimeout> | null;
}

// ---------------------------------------------------------------------------
// Replay buffer — ring buffer of recent PTY output per session
// ---------------------------------------------------------------------------

class SessionRingBuffer {
  private chunks: (string | null)[];
  private head = 0;
  private tail = 0;
  private count = 0;
  private size = 0;
  private capacity: number;
  private maxBytes: number;
  private initialCapacity: number;

  constructor(maxBytes: number, initialCapacity = 256) {
    this.maxBytes = maxBytes;
    this.initialCapacity = initialCapacity;
    this.capacity = initialCapacity;
    this.chunks = new Array(initialCapacity).fill(null);
  }

  push(data: string): void {
    while (this.size + data.length > this.maxBytes && this.count > 0) {
      const removed = this.chunks[this.head] ?? "";
      this.chunks[this.head] = null;
      this.head = (this.head + 1) % this.capacity;
      this.count--;
      this.size -= removed.length;
    }

    // Shrink if capacity is oversized after evictions
    this.maybeShrink();

    if (this.count === this.capacity) {
      this.grow();
    }

    this.chunks[this.tail] = data;
    this.tail = (this.tail + 1) % this.capacity;
    this.count++;
    this.size += data.length;
  }

  toArray(): string[] {
    const result: string[] = [];
    for (let i = 0; i < this.count; i++) {
      const chunk = this.chunks[(this.head + i) % this.capacity];
      if (chunk != null) result.push(chunk);
    }
    return result;
  }

  private grow(): void {
    const newCapacity = this.capacity * 2;
    const newChunks: (string | null)[] = new Array(newCapacity).fill(null);
    for (let i = 0; i < this.count; i++) {
      newChunks[i] = this.chunks[(this.head + i) % this.capacity];
    }
    this.chunks = newChunks;
    this.head = 0;
    this.tail = this.count;
    this.capacity = newCapacity;
  }

  private maybeShrink(): void {
    if (this.capacity > this.initialCapacity && this.count < this.capacity / 4) {
      const newCapacity = Math.max(this.initialCapacity, Math.floor(this.capacity / 2));
      const newChunks: (string | null)[] = new Array(newCapacity).fill(null);
      for (let i = 0; i < this.count; i++) {
        newChunks[i] = this.chunks[(this.head + i) % this.capacity];
      }
      this.chunks = newChunks;
      this.head = 0;
      this.tail = this.count;
      this.capacity = newCapacity;
    }
  }
}

class ReplayBuffer {
  private buffers = new Map<string, SessionRingBuffer>();
  private maxBytes: number;

  constructor(maxKB: number) {
    this.maxBytes = maxKB * 1024;
  }

  push(sessionId: string, data: string): void {
    let ring = this.buffers.get(sessionId);
    if (!ring) {
      ring = new SessionRingBuffer(this.maxBytes);
      this.buffers.set(sessionId, ring);
    }
    ring.push(data);
  }

  get(sessionId: string): string[] {
    return this.buffers.get(sessionId)?.toArray() ?? [];
  }

  remove(sessionId: string): void {
    this.buffers.delete(sessionId);
  }

  clear(): void {
    this.buffers.clear();
  }
}

// ---------------------------------------------------------------------------
// RelayClient
// ---------------------------------------------------------------------------

export class RelayClient extends EventEmitter {
  private ws: import("ws").WebSocket | null = null;
  private trackedSessions = new Map<string, TrackedSession>();
  /** Lineage key each session was last registered with (re-register when it changes). */
  private registeredLineage = new Map<string, string>();
  /** Sessions the relay refused to register (id held by another user): kept local. */
  private refusedSessions: ReadonlySet<string> = new Set();
  /** Local session id <-> the id the relay knows it by (a fresh random one after a refused registration). */
  private readonly relaySessionIds = new RelaySessionIds();
  private replayBuffer: ReplayBuffer;
  private readonly replayCoalescer = createReplayCoalescer<TrackedSession>();
  private readonly backpressureResync = createBackpressureResync<TrackedSession>({
    bufferedAmount: () => this.ws?.bufferedAmount ?? 0,
    resync: (tracked) => this.sendEncryptedReplay(tracked),
    isActive: (tracked) => this.trackedSessions.get(tracked.sessionId) === tracked,
    onError: (err) => debugLog(`relay: resync after backpressure failed: ${String(err)}`),
  });
  private storeUnsub: (() => void) | null = null;

  // Reconnection state
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private shouldReconnect = false;
  private isHandlingAuthFailure = false;
  /** An access token the relay refused and that could not be refreshed. */
  private deadAuthToken: string | null = null;
  /** Called once each time the session turns out to need a new login. */
  onNeedsLogin: (() => void) | null = null;
  /** True while connect() is getting a fresh token before opening a socket. */
  private preparingConnect = false;

  // Sleep/wake detection: a timer that notices the clock jumped.
  private wakeTimer: ReturnType<typeof setInterval> | null = null;
  private lastWakeTick = 0;
  static readonly WAKE_TICK_MS = 10_000;
  /** A tick this late means the machine slept (or was frozen) meanwhile. */
  static readonly WAKE_GAP_MS = 45_000;
  private tokenRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private tokenRefreshRetries = 0;
  private static readonly MAX_TOKEN_REFRESH_RETRIES = 10;

  // Heartbeat state
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;

  private started = false;

  // Analytics
  private lastPingTime = 0;
  private connectSpan: Span | null = null;
  private errorSafetyTimer: ReturnType<typeof setTimeout> | null = null;

  // Rate limiters
  private inputLimiter = new RateLimiter(30, 30); // 30 inputs/sec per key
  private browseLimiter = new RateLimiter(10, 10); // 10 browse requests/sec
  private createSessionLimiter = new RateLimiter(1, 0.2); // 1 per 5 seconds
  private answerLimiter = new RateLimiter(5, 1); // 5 answers burst, 1/sec per session

  // Teammates watching read-only: they get the E2E key, never input
  private viewerAccess = new ViewerAccess();

  // Attention items, orchestrator plan and answers from the web
  private liveWork = createRelayLiveWork({
    send: (msg) => this.send(msg),
    allowAnswer: (sessionId) => this.answerLimiter.allow(sessionId),
    log: (line) => debugLog(line),
  });

  // Cached driver list (avoids re-checking installed status on every poll)
  private cachedDriversResult: Array<{ name: string; displayName: string; installed: boolean; models: any[] }> | null = null;
  private cachedDriversTimestamp = 0;
  private static readonly DRIVERS_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

  // Ticket job path (session continuity)
  private jobRunner: JobRunner;
  /** Tickets assigned from the board to this machine's orchestrator. */
  private readonly boardTickets: BoardTicketDesk;

  // Runner presence for the job orchestrator
  private runnerHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private stopOrchestratorWatch: (() => void) | null = null;
  private readonly runnerHeartbeatMs: number;
  static readonly RUNNER_HEARTBEAT_MS = 30_000;

  constructor(options: { runnerHeartbeatMs?: number } = {}) {
    super();
    this.runnerHeartbeatMs = options.runnerHeartbeatMs ?? RelayClient.RUNNER_HEARTBEAT_MS;
    const maxKB = settingsStore.getState().config.relay.maxReplayBufferKB;
    this.replayBuffer = new ReplayBuffer(maxKB);
    this.jobRunner = this.createJobRunner();
    this.boardTickets = createBoardTicketDesk({ send: (msg) => this.send(msg), runner: this.jobRunner });
    teamMemory.setSender((msg) => this.send(msg));
  }

  private get e2eEnabled(): boolean {
    return settingsStore.getState().config.relay.e2eEncryption;
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.shouldReconnect = true;
    this.reconnectAttempt = 0;

    // Restore the ticket ↔ agent session ↔ worktree map (drops vanished worktrees)
    await ticketTracker.load().catch((err) =>
      debugLog(`relay: loading tickets.json failed: ${err}`),
    );

    // Clean up stale worktree manifest entries from previous sessions
    const projectCwds = ticketTracker.getTrackedProjectCwds();
    const cwd = projectCwds[0] ?? process.cwd();
    await pruneStaleEntries(cwd).catch((err) =>
      debugLog(`relay: worktree prune on startup failed: ${err}`),
    );

    // Drop tickets (and their clean worktrees) whose last job is long done
    const retentionDays = settingsStore.getState().config.agents.ticketRetentionDays;
    if (retentionDays > 0) {
      await this.cleanupTickets({ retentionMs: retentionDays * DAY_MS });
    }

    await this.watchSessions();
    this.startWakeWatch();
    await this.connect();
  }

  /**
   * Stop the relay connection. `shuttingDown` says the whole CLI is quitting
   * (not a logout or the relay being switched off, where sessions live on):
   * the sessions still open then get their summary before the socket closes.
   */
  async stop(options: { shuttingDown?: boolean } = {}): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.shouldReconnect = false;
    this.boardTickets.dropAll();

    // First, while the socket is still open; the work below gives it time to leave.
    if (options.shuttingDown) {
      const sent = flushSessionSummaries();
      if (sent > 0) debugLog(`relay: sent ${sent} session summar${sent === 1 ? "y" : "ies"} on shutdown`);
    }

    // Auto-save all worktrees before shutting down
    await ticketTracker.flush();
    const projectCwds = ticketTracker.getTrackedProjectCwds();
    for (const cwd of projectCwds) {
      await autoSaveAllWorktrees(cwd).catch((err) =>
        debugLog(`relay: worktree auto-save failed for ${cwd}: ${err}`),
      );
    }

    if (this.storeUnsub) {
      this.storeUnsub();
      this.storeUnsub = null;
    }

    this.clearReconnectTimer();
    this.clearHeartbeat();
    this.clearRunnerHeartbeat();
    this.clearTokenRefreshTimer();
    this.clearWakeWatch();
    this.clearSessionDead();

    // Clean up orphaned connect span
    if (this.connectSpan) {
      this.connectSpan.end();
      this.connectSpan = null;
    }

    // Clean up error safety timer
    if (this.errorSafetyTimer) {
      clearTimeout(this.errorSafetyTimer);
      this.errorSafetyTimer = null;
    }

    // Untrack all sessions
    for (const tracked of this.trackedSessions.values()) {
      this.untrackSession(tracked);
    }
    this.trackedSessions.clear();
    this.registeredLineage.clear();
    this.replayBuffer.clear();
    this.cachedDriversResult = null;
    clearViewerCounts();
    this.inputLimiter.clear();
    this.browseLimiter.clear();
    this.createSessionLimiter.clear();

    if (this.ws) {
      const ws = this.ws;
      // The last messages (summaries of sessions closed or still open at quit)
      // may still be buffered. Best effort and bounded: returns at once when
      // nothing is waiting, and quitting never waits long for a slow connection.
      if (options.shuttingDown) await waitForSocketDrain(() => ws.bufferedAmount);
      ws.close(1000);
      this.ws = null;
    }

    setRelayConnectionStatus("disconnected");
  }

  // -------------------------------------------------------------------------
  // WebSocket connection
  // -------------------------------------------------------------------------

  private async connect(): Promise<void> {
    // Pick up a refresh or a new login done by another Flaio process.
    settingsStore.getState().reloadTokens();
    let token = settingsStore.getState().config.relay.authToken;
    if (token && token === this.deadAuthToken) {
      // The relay refused this token and it cannot be refreshed. Wait for a
      // new login (Ctrl+L, or `flaio login` in any terminal) instead of
      // knocking again.
      this.scheduleReconnect();
      return;
    }
    this.clearSessionDead();
    if (!token) {
      debugLog("relay: no auth token — skipping connect");
      setRelayConnectionStatus("disconnected");
      return;
    }

    // After sleep or an outage the access token has usually expired. Renew
    // it first: connecting with it would only be refused.
    const exp = getTokenExpiry(token);
    if (exp != null && exp * 1000 - Date.now() < 30_000) {
      if (this.preparingConnect) return;
      this.preparingConnect = true;
      let result: Awaited<ReturnType<typeof refreshAuthTokenDetailed>>;
      try {
        result = await refreshAuthTokenDetailed();
      } finally {
        this.preparingConnect = false;
      }
      if (!this.shouldReconnect) return;
      if (!result.ok) {
        if (result.reason === "network") {
          debugLog("relay: cannot renew the token (offline?) — will retry");
        } else {
          debugLog(`relay: token cannot be renewed (${result.reason}) — waiting for a new login`);
          this.markSessionDead(token);
        }
        this.scheduleReconnect();
        return;
      }
      token = result.token;
    }

    setRelayConnectionStatus("connecting");
    this.connectSpan = startTransaction("relay.connect", "websocket.connect");

    try {
      // Clean up previous WebSocket if it exists (e.g. on reconnect)
      if (this.ws) {
        this.ws.removeAllListeners();
        if (this.ws.readyState === this.ws.OPEN || this.ws.readyState === this.ws.CONNECTING) {
          this.ws.close();
        }
        this.ws = null;
      }

      // Dynamic import — ws is a dependency we expect to be available
      const { default: WebSocket } = await import("ws");

      const relayUrl = relayEndpoint(settingsStore.getState().config.relay.relayUrl);
      this.ws = new WebSocket(relayUrl);

      this.ws.on("open", () => {
        debugLog("relay: connected to relay server");
        this.connectSpan?.end();
        this.connectSpan = null;
        setRelayConnectionStatus("authenticating");
        this.send({ type: "cli_auth", token });
        this.startHeartbeat();
        trackCliEvent("cli_relay_connected", {
          attempt: this.reconnectAttempt,
        });
      });

      this.ws.on("message", (raw) => {
        try {
          const parsed = JSON.parse(raw.toString());
          const result = RelayToCliMsgSchema.safeParse(parsed);
          if (!result.success) {
            debugLog(`relay: invalid message schema: ${result.error.message}`);
            return;
          }
          this.handleMessage(toLocalSessionIds(result.data, this.relaySessionIds));
        } catch {
          debugLog("relay: invalid JSON from relay");
        }
      });

      this.ws.on("close", (code) => {
        debugLog(`relay: disconnected (code ${code})`);
        this.ws = null;
        this.clearHeartbeat();
        this.clearRunnerHeartbeat();
        clearViewerCounts();

        // Cancel the error handler safety-net timer — close already fired
        if (this.errorSafetyTimer) {
          clearTimeout(this.errorSafetyTimer);
          this.errorSafetyTimer = null;
        }

        // Clear viewer keys on disconnect — viewers must re-handshake
        this.viewerAccess.clear();
        for (const tracked of this.trackedSessions.values()) {
          tracked.viewerKeys.clear();
        }

        if (this.shouldReconnect && !this.isHandlingAuthFailure) {
          setRelayConnectionStatus("disconnected");
          this.scheduleReconnect();
        }
      });

      this.ws.on("error", (err) => {
        debugLog(`relay: WebSocket error: ${err.message}`);
        if (this.connectSpan) {
          this.connectSpan.setStatus({ code: 2, message: err.message });
          this.connectSpan.end();
          this.connectSpan = null;
        }
        setRelayConnectionStatus("error", err.message);
        // Note: "error" is always followed by "close" in the ws library,
        // so reconnect is handled in the "close" handler. If for some reason
        // "close" doesn't fire, schedule reconnect as a safety net.
        this.errorSafetyTimer = setTimeout(() => {
          this.errorSafetyTimer = null;
          if (this.ws && this.shouldReconnect && this.ws.readyState > 1) {
            debugLog("relay: error handler safety net — forcing reconnect");
            this.ws = null;
            this.clearHeartbeat();
            this.scheduleReconnect();
          }
        }, 5000);
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      debugLog(`relay: failed to connect: ${message}`);
      // End orphaned connect span
      if (this.connectSpan) {
        this.connectSpan.setStatus({ code: 2, message });
        this.connectSpan.end();
        this.connectSpan = null;
      }
      setRelayConnectionStatus("error", message);

      if (this.shouldReconnect) {
        this.scheduleReconnect();
      }
    }
  }

  // -------------------------------------------------------------------------
  // Message handling
  // -------------------------------------------------------------------------

  private handleMessage(msg: RelayToCliMsg): void {
    switch (msg.type) {
      case "relay_auth_ok":
        debugLog("relay: authenticated");
        setRelayConnectionStatus("connected", undefined, 0);
        this.reconnectAttempt = 0;
        this.isHandlingAuthFailure = false;
        this.scheduleTokenRefresh();
        // Register all current sessions
        this.registerAllSessions();
        // Announce this machine as a job runner (again after every reconnect)
        void this.registerRunner();
        break;

      case "relay_auth_fail":
        debugLog(`relay: auth failed: ${msg.reason}`);
        setRelayConnectionStatus("error", `Auth failed: ${msg.reason}`);
        // Try refreshing the token before giving up
        this.handleAuthFailure();
        break;

      case "relay_input":
        if (!this.viewerAccess.mayInput(msg.sessionId, msg.viewerId)) {
          debugLog(`relay: refusing input from read-only viewer ${msg.viewerId} on ${msg.sessionId}`);
          break;
        }
        this.handleRelayInput(msg.sessionId, msg.data);
        break;

      case "relay_resize":
        this.handleRelayResize(msg.sessionId, msg.cols, msg.rows);
        break;

      case "relay_viewer_joined":
        debugLog(`relay: viewer ${msg.viewerId} joined session ${msg.sessionId}${msg.readonly ? " (read-only)" : ""}`);
        this.viewerAccess.note(msg.sessionId, msg.viewerId, msg.readonly);
        updateViewerCount(msg.sessionId, 1);
        break;

      case "relay_viewer_left":
        debugLog(`relay: viewer ${msg.viewerId} left session ${msg.sessionId}`);
        updateViewerCount(msg.sessionId, -1);
        this.viewerAccess.leave(msg.sessionId, msg.viewerId);
        this.cleanupViewerCrypto(msg.sessionId, msg.viewerId);
        this.browseLimiter.removeKey(msg.viewerId);
        this.inputLimiter.removeKey(msg.viewerId);
        break;

      case "relay_create_session":
        this.handleRelayCreateSession(msg.driverName, msg.cwd);
        break;

      case "relay_browse_dir":
        this.handleBrowseDir(msg.requestId, msg.viewerId, msg.path);
        break;

      case "relay_browse_files":
        this.handleBrowseFiles(msg.requestId, msg.viewerId, msg.path);
        break;

      case "relay_ping":
        if (this.lastPingTime > 0) {
          const latencyMs = Date.now() - this.lastPingTime;
          trackCliEvent("cli_relay_latency", { latencyMs });
          Sentry.setMeasurement("relay.ping_latency", latencyMs, "millisecond");
        }
        this.lastPingTime = Date.now();
        this.send({ type: "cli_pong" });
        this.resetPongTimer();
        break;

      case "relay_viewer_public_key":
        // A read-only teammate gets the key too (output only): the relay lets a
        // read-only viewer offer a key for itself alone, and input stays refused.
        this.viewerAccess.note(msg.sessionId, msg.viewerId, msg.readonly);
        if (mayShareKeyWith(msg.readonly, teamSharingClaim().shareTerminalWithTeam)) this.handleViewerPublicKey(msg.sessionId, msg.viewerId, msg.publicKey, msg.readonly === true);
        break;

      case "relay_encrypted_input":
        if (!this.viewerAccess.mayInput(msg.sessionId, msg.viewerId)) {
          debugLog(`relay: refusing encrypted input from read-only viewer ${msg.viewerId} on ${msg.sessionId}`);
          break;
        }
        this.handleEncryptedInput(msg.sessionId, msg.viewerId, msg.data);
        break;

      case "relay_start_planning":
        this.handleStartPlanning(msg);
        break;

      case "relay_start_interactive_planning":
        this.handleStartInteractivePlanning(msg);
        break;

      case "relay_start_implementation":
        this.handleStartImplementation(msg);
        break;

      case "relay_request_changes":
        this.handleRequestChanges(msg);
        break;

      case "relay_run_job":
        this.handleRunJob(msg);
        break;

      case "relay_cancel_job":
        this.handleCancelJob(msg);
        break;

      case "relay_request_git_info":
        this.handleRequestGitInfo(msg.requestId, msg.viewerId, msg.cwd);
        break;

      case "relay_close_session":
        debugLog(`relay: close session request for ${msg.sessionId}`);
        appStore.getState().closeSession(msg.sessionId);
        break;

      case "relay_list_drivers":
        this.handleListDrivers(msg.viewerId);
        break;

      case "relay_user_settings":
        this.handleUserSettings(msg);
        break;

      case "relay_repo_detected":
        this.handleRepoDetected(msg);
        break;

      case "relay_session_register_refused":
        this.handleRegisterRefused(msg.sessionId);
        break;

      case "relay_team_memory":
        teamMemory.handleTeamMemory(msg);
        break;

      case "relay_memory_search_result":
        teamMemory.handleSearchResult(msg);
        break;

      case "relay_memory_propose_result":
        teamMemory.handleProposeResult(msg);
        break;

      case "relay_answer_attention":
        void applyWebAnswer(msg, webAnswerDeps(this.liveWork));
        break;
    }
  }

  private async handleAuthFailure(): Promise<void> {
    this.isHandlingAuthFailure = true;
    const failedToken = settingsStore.getState().config.relay.authToken ?? null;
    debugLog("relay: attempting token refresh...");
    const result = await refreshAuthTokenDetailed();
    this.isHandlingAuthFailure = false;
    if (result.ok) {
      debugLog("relay: token refreshed, reconnecting");
      this.reconnectAttempt = 0;
    } else if (result.reason === "network") {
      debugLog("relay: token refresh failed — will retry on next reconnect");
    } else {
      // Only a new login helps. Keep polling the config file so that
      // `flaio login` in another terminal reconnects this process without a
      // restart (see connect()).
      debugLog(`relay: token cannot be refreshed (${result.reason}) — waiting for a new login`);
      this.markSessionDead(failedToken);
    }
    this.scheduleReconnect();
  }

  private markSessionDead(token: string | null | undefined): void {
    if (!token) return;
    const isNew = this.deadAuthToken !== token;
    this.deadAuthToken = token;
    setRelayNeedsLogin(true);
    if (isNew) {
      try {
        this.onNeedsLogin?.();
      } catch (err) {
        debugLog(`relay: onNeedsLogin failed: ${err}`);
      }
    }
  }

  private clearSessionDead(): void {
    this.deadAuthToken = null;
    setRelayNeedsLogin(false);
  }

  // -------------------------------------------------------------------------
  // Sleep / wake
  // -------------------------------------------------------------------------

  private startWakeWatch(): void {
    this.clearWakeWatch();
    this.lastWakeTick = Date.now();
    this.wakeTimer = setInterval(() => {
      const now = Date.now();
      const gap = now - this.lastWakeTick;
      this.lastWakeTick = now;
      if (gap > RelayClient.WAKE_GAP_MS) {
        debugLog(`relay: clock jumped ${Math.round(gap / 1000)}s — machine woke up`);
        this.reconnectNow();
        return;
      }
      // Waiting for a new login while the old connection is still open: no
      // reconnect loop is running to notice one, so look here.
      if (this.deadAuthToken && this.ws) {
        const stored = settingsStore.getState().reloadTokens();
        if (stored?.authToken && stored.authToken !== this.deadAuthToken) {
          this.clearSessionDead();
          this.scheduleTokenRefresh();
        }
      }
    }, RelayClient.WAKE_TICK_MS);
    this.wakeTimer.unref?.();
  }

  private clearWakeWatch(): void {
    if (this.wakeTimer) {
      clearInterval(this.wakeTimer);
      this.wakeTimer = null;
    }
  }

  /**
   * Reconnect right away instead of waiting for a ping timeout or a backoff
   * delay: after the machine wakes up, or after the user signed in again.
   * A socket that was open across a sleep is dead on the server side even if
   * it still looks open here, so it is dropped.
   */
  reconnectNow(): void {
    if (!this.started || !this.shouldReconnect) return;
    this.reconnectAttempt = 0;
    this.clearReconnectTimer();
    if (this.ws) {
      // The close handler schedules the reconnect (1 s, first attempt).
      try {
        this.ws.terminate();
      } catch {
        /* already closed */
      }
      return;
    }
    void this.connect();
  }

  private handleRelayInput(sessionId: string, base64Data: string): void {
    const shareMode = settingsStore.getState().config.relay.defaultShareMode;
    if (shareMode === "read-only") {
      debugLog(`relay: ignoring input for ${sessionId} (read-only mode)`);
      return;
    }

    if (!this.inputLimiter.allow(sessionId)) {
      debugLog(`relay: rate limited input for ${sessionId}`);
      return;
    }

    const session = getSessionInstance(sessionId);
    if (!session) return;

    const data = Buffer.from(base64Data, "base64").toString("utf-8");
    session.scrollToBottom();
    session.write(data);
  }

  private handleRelayResize(sessionId: string, cols: number, rows: number): void {
    const session = getSessionInstance(sessionId);
    if (!session) return;
    session.resize(cols, rows);
  }

  private resolveCwd(cwd: string): string {
    const home = process.env.HOME ?? os.homedir();
    let resolved: string;
    if (cwd.startsWith("~/")) {
      resolved = cwd.replace("~", home);
    } else if (cwd === "~") {
      resolved = home;
    } else {
      resolved = cwd;
    }
    // Normalize to prevent path traversal (e.g. ../../etc/passwd)
    resolved = path.resolve(resolved);
    // Validate the resolved path is within the user's home directory
    if (!resolved.startsWith(home + path.sep) && resolved !== home) {
      throw new Error(`Path traversal blocked: ${cwd} resolves outside home directory`);
    }
    return resolved;
  }

  private handleRelayCreateSession(driverName: string, cwd: string): void {
    if (!this.createSessionLimiter.allow("global")) {
      debugLog("relay: rate limited session creation");
      return;
    }

    const resolvedCwd = this.resolveCwd(cwd);

    debugLog(`relay: create session request: driver=${driverName} cwd=${resolvedCwd}`);
    try {
      const session = appStore.getState().createSession(driverName, resolvedCwd);
      if (session) {
        session.start().catch((err) => debugLog(`relay: session start failed: ${err}`));
      } else {
        debugLog(`relay: createSession returned null (driver "${driverName}" not found?)`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      debugLog(`relay: failed to create session: ${message}`);
    }
  }

  private handleRepoDetected(msg: RelayToCliMsg & { type: "relay_repo_detected" }): void {
    debugLog(
      `relay: repo detected session=${msg.sessionId} org=${msg.orgName} repo=${msg.repoFullName}`,
    );

    setSessionOrgSettings(msg.sessionId, {
      orgId: msg.orgId,
      orgName: msg.orgName,
      repoId: msg.repoId,
      repoName: msg.repoName,
      repoFullName: msg.repoFullName,
      settings: msg.settings,
      enforced: msg.enforced,
      sessionSummariesEnabled: msg.sessionSummariesEnabled === true,
    });

    this.emit("repo_detected", {
      sessionId: msg.sessionId,
      orgId: msg.orgId,
      orgName: msg.orgName,
      repoFullName: msg.repoFullName,
      settings: msg.settings,
      enforced: msg.enforced,
    });
  }

  private handleUserSettings(msg: RelayToCliMsg & { type: "relay_user_settings" }): void {
    debugLog("relay: received user settings");
    setWorktreeDefaults(msg.worktreeDefaults);

    // Sync to local config file
    settingsStore.getState().update({
      worktree: msg.worktreeDefaults,
    });
  }

  // TODO: Web app polls this every 5s (code-relay-server epics.ts refreshSessionsPollingEpic).
  // Consider increasing interval to 30-60s or switching to push-based updates.
  private async handleListDrivers(viewerId: string): Promise<void> {
    this.send({ type: "cli_drivers_result", viewerId, drivers: await this.getDriverList() });
  }

  private async getDriverList(): Promise<NonNullable<RelayClient["cachedDriversResult"]>> {
    const now = Date.now();
    if (!this.cachedDriversResult || now - this.cachedDriversTimestamp > RelayClient.DRIVERS_CACHE_TTL_MS) {
      const allDrivers = getAllDrivers();
      this.cachedDriversResult = await Promise.all(
        allDrivers.map(async (d) => ({
          name: d.name,
          displayName: d.displayName,
          installed: await d.checkInstalled(),
          models: d.listModels(),
        })),
      );
      this.cachedDriversTimestamp = now;
    }
    return this.cachedDriversResult;
  }

  // -------------------------------------------------------------------------
  // Runner presence (job orchestrator)
  // -------------------------------------------------------------------------

  /** cli_runner_register, then cli_runner_heartbeat every 30s while connected. */
  private async registerRunner(): Promise<void> {
    const ws = this.ws;
    this.clearRunnerHeartbeat();
    let msg: Awaited<ReturnType<typeof buildRunnerRegisterMsg>>;
    try {
      const drivers = (await this.getDriverList()).filter((d) => d.installed).map((d) => d.name);
      msg = await buildRunnerRegisterMsg({
        runnerId: ticketTracker.getRunnerId(),
        drivers,
        projectCwds: ticketTracker.getTrackedProjectCwds(),
        maxConcurrent: settingsStore.getState().config.agents.maxConcurrentJobs,
        label: machineLabel(settingsStore.getState().config.relay, process.env),
        workspaceId: registrationWorkspaceId(settingsStore.getState().config.workspace, getCurrentUid()),
        orchestratorRunning: isOrchestratorRunning,
      });
    } catch (err) {
      debugLog(`relay: building runner registration failed: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    // The connection changed while gathering: the new one registers itself.
    if (!ws || this.ws !== ws) return;
    // Read the job list only now: it must match what is running when the message leaves.
    this.send({ ...msg, activeJobIds: this.boardTickets.activeJobIds() });
    this.boardTickets.repeatClaims();
    debugLog(`relay: registered runner ${msg.runner.id} (drivers: ${msg.runner.drivers.join(", ") || "none"})`);

    const runnerId = msg.runner.id;
    const heartbeat = () => {
      if (this.ws !== ws) {
        this.clearRunnerHeartbeat();
        return;
      }
      this.send({
        type: "cli_runner_heartbeat",
        runnerId,
        activeJobs: this.boardTickets.activeJobCount(),
        activeJobIds: this.boardTickets.activeJobIds(),
        orchestratorRunning: isOrchestratorRunning(),
      });
    };
    this.runnerHeartbeatTimer = setInterval(heartbeat, this.runnerHeartbeatMs);
    this.runnerHeartbeatTimer.unref?.();
    this.stopOrchestratorWatch = watchOrchestratorRunning(heartbeat);
  }

  private clearRunnerHeartbeat(): void {
    this.stopOrchestratorWatch?.();
    this.stopOrchestratorWatch = null;
    if (this.runnerHeartbeatTimer) {
      clearInterval(this.runnerHeartbeatTimer);
      this.runnerHeartbeatTimer = null;
    }
  }

  /** Remove tickets (and clean worktrees) whose last job ended long ago. */
  private async cleanupTickets(opts: { retentionMs: number; only?: string[] }): Promise<void> {
    try {
      const { removed, kept } = await cleanupTickets(
        { tracker: ticketTracker, isBusy: (id) => this.jobRunner.isTicketBusy(id) || this.boardTickets.heldTicket(id) !== null },
        opts,
      );
      if (removed.length || kept.length) {
        debugLog(`relay: ticket cleanup removed ${removed.length}, kept ${kept.length} with unsaved work`);
      }
    } catch (err) {
      debugLog(`relay: ticket cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async browseFileSystem(
    requestId: string,
    viewerId: string,
    dirPath: string,
    includeFiles: boolean,
  ): Promise<void> {
    if (!this.browseLimiter.allow(viewerId)) {
      debugLog(`relay: rate limited browse from ${viewerId}`);
      const base = { requestId, viewerId, resolvedPath: dirPath, directories: [], error: "Rate limited — try again" };
      this.send(includeFiles
        ? { type: "cli_browse_files_result", ...base, files: [] }
        : { type: "cli_browse_dir_result", ...base });
      return;
    }

    let resolvedPath: string;
    try {
      resolvedPath = this.resolveCwd(dirPath);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      debugLog(`relay: browse path blocked: ${message}`);
      const base = { requestId, viewerId, resolvedPath: dirPath, directories: [], error: message };
      this.send(includeFiles
        ? { type: "cli_browse_files_result", ...base, files: [] }
        : { type: "cli_browse_dir_result", ...base });
      return;
    }

    try {
      const entries = await fs.readdir(resolvedPath, { withFileTypes: true });
      const sortLocale = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" });
      const directories = entries
        .filter((e) => e.isDirectory() && !e.name.startsWith("."))
        .map((e) => e.name)
        .sort(sortLocale);

      if (includeFiles) {
        const files = entries
          .filter((e) => e.isFile() && !e.name.startsWith("."))
          .map((e) => e.name)
          .sort(sortLocale);
        this.send({
          type: "cli_browse_files_result",
          requestId,
          viewerId,
          resolvedPath: path.resolve(resolvedPath),
          directories,
          files,
          error: null,
        });
      } else {
        this.send({
          type: "cli_browse_dir_result",
          requestId,
          viewerId,
          resolvedPath: path.resolve(resolvedPath),
          directories,
          error: null,
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      debugLog(`relay: browse failed: ${message}`);
      const base = { requestId, viewerId, resolvedPath: path.resolve(resolvedPath), directories: [], error: message };
      this.send(includeFiles
        ? { type: "cli_browse_files_result", ...base, files: [] }
        : { type: "cli_browse_dir_result", ...base });
    }
  }

  private async handleBrowseDir(requestId: string, viewerId: string, dirPath: string): Promise<void> {
    return this.browseFileSystem(requestId, viewerId, dirPath, false);
  }

  private async handleBrowseFiles(requestId: string, viewerId: string, dirPath: string): Promise<void> {
    return this.browseFileSystem(requestId, viewerId, dirPath, true);
  }

  private async handleRequestGitInfo(requestId: string, viewerId: string, cwd: string): Promise<void> {
    let resolvedPath: string;
    try {
      resolvedPath = this.resolveCwd(cwd);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.send({
        type: "cli_git_info_result",
        requestId,
        viewerId,
        branch: null,
        remoteUrl: null,
        commits: [],
        changedFiles: 0,
        isClean: true,
        error: message,
      });
      return;
    }

    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);

    const execGit = async (args: string[]): Promise<string> => {
      const { stdout } = await execFileAsync("git", args, {
        cwd: resolvedPath,
        timeout: 5000,
      });
      return stdout.trim();
    };

    try {
      // Run git commands in parallel
      const [branchResult, remoteResult, logResult, statusResult] = await Promise.allSettled([
        execGit(["rev-parse", "--abbrev-ref", "HEAD"]),
        execGit(["remote", "get-url", "origin"]),
        execGit(["log", "--format=%H%n%s%n%an%n%ct", "-5"]),
        execGit(["status", "--porcelain"]),
      ]);

      const branch = branchResult.status === "fulfilled" ? branchResult.value : null;
      const remoteUrl = remoteResult.status === "fulfilled" ? remoteResult.value : null;

      // Parse commits from git log output
      const commits: { hash: string; message: string; author: string; timestamp: number }[] = [];
      if (logResult.status === "fulfilled" && logResult.value) {
        const lines = logResult.value.split("\n");
        for (let i = 0; i + 3 < lines.length; i += 4) {
          commits.push({
            hash: lines[i] ?? "",
            message: lines[i + 1] ?? "",
            author: lines[i + 2] ?? "",
            timestamp: parseInt(lines[i + 3] ?? "0", 10),
          });
        }
      }

      // Parse status output
      const statusOutput = statusResult.status === "fulfilled" ? statusResult.value : "";
      const changedFiles = statusOutput ? statusOutput.split("\n").filter(Boolean).length : 0;
      const isClean = changedFiles === 0;

      this.send({
        type: "cli_git_info_result",
        requestId,
        viewerId,
        branch,
        remoteUrl,
        commits,
        changedFiles,
        isClean,
        error: null,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      debugLog(`relay: git info failed: ${message}`);
      this.send({
        type: "cli_git_info_result",
        requestId,
        viewerId,
        branch: null,
        remoteUrl: null,
        commits: [],
        changedFiles: 0,
        isClean: true,
        error: message,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Phase 3: Shared helpers
  // -------------------------------------------------------------------------

  /**
   * Resolve worktree for a ticket — reuses existing worktree or creates a new one.
   * Returns the effective cwd, worktree path, and branch name.
   */
  private async resolveWorktree(
    resolvedCwd: string,
    ticketId: string,
    useWorktree: boolean | undefined,
  ): Promise<{ effectiveCwd: string; worktreePath: string | null; branchName: string | null }> {
    if (!useWorktree) return { effectiveCwd: resolvedCwd, worktreePath: null, branchName: null };
    const existingWt = ticketTracker.getWorktreeInfo(ticketId);
    if (existingWt?.worktreePath) {
      return {
        effectiveCwd: existingWt.worktreePath,
        worktreePath: existingWt.worktreePath,
        branchName: existingWt.branchName,
      };
    }
    const wt = await createWorktree(resolvedCwd, ticketId);
    if (wt) {
      return { effectiveCwd: wt.worktreePath, worktreePath: wt.worktreePath, branchName: wt.branchName };
    }
    return { effectiveCwd: resolvedCwd, worktreePath: null, branchName: null };
  }

  /**
   * Merge org-level system instructions with per-request instructions, deduped.
   */
  private mergeInstructions(sessionId: string | undefined, systemInstructions: string[]): string[] {
    const orgSettings = sessionId ? getSessionOrgSettings(sessionId) : undefined;
    const orgInstructions = orgSettings?.settings.systemInstructions?.map((i) => i.content) ?? [];
    return [...new Set([...orgInstructions, ...systemInstructions])];
  }

  // -------------------------------------------------------------------------
  // Ticket jobs (WS-A1): relay_run_job / relay_cancel_job, and the legacy
  // relay_start_* / relay_request_changes mapped onto the same job path.
  // -------------------------------------------------------------------------

  /** WS-A2 seam: replace the default brief writer (src/workspace). */
  public setTicketWorkspace(workspace: TicketWorkspaceWriter): void {
    this.jobRunner.setTicketWorkspace(workspace);
  }

  /** WS-A2 seam: provide the Flaio MCP config for ticket jobs (src/mcp getMcpSpawnConfig). */
  public setMcpSpawnConfigProvider(provider: McpSpawnConfigProvider): void {
    this.jobRunner.setMcpSpawnConfigProvider(provider);
  }

  private createJobRunner(): JobRunner {
    return new JobRunner({
      send: (msg) => this.send(msg),
      resolveCwd: (cwd) => this.resolveCwd(cwd),
      resolveWorktree: (resolvedCwd, ticketId, useWorktree) =>
        this.resolveWorktree(resolvedCwd, ticketId, useWorktree),
      getDriver: (name) => getDriver(name),
      createSession: createJobSession,
      getSession: (sessionId) => getSessionInstance(sessionId),
      closeSession: (sessionId) => appStore.getState().closeSession(sessionId),
      markSessionOutcome: (sessionId, outcome) => markSessionOutcome(sessionId, outcome),
      announceSession: (session, meta) => {
        appStore.getState().setSessionMeta(session.id, meta);
        this.registerSession(session.id);
      },
      tracker: ticketTracker,
      idleTimeoutMs: () => settingsStore.getState().config.agents.ticketIdleTimeoutMs,
      // The agent commits, Flaio pushes: sync the ticket branch before a job, push it after.
      ticketGit: flaioTicketGit,
      // What this CLI can serve a ticket agent (team memory, when it is on).
      offeredTicketTools: () => servableTools("ticket"),
    });
  }

  private runJobSafely(label: string, fn: () => Promise<unknown>): void {
    fn().catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      debugLog(`relay: ${label} error: ${message}`);
    });
  }

  private handleRunJob(msg: RelayRunJobMsg): void {
    debugLog(`relay: run job ${msg.job.id} (${msg.job.kind}) ticket=${msg.ticket.id}`);
    this.runJobSafely("relay_run_job", () => this.boardTickets.take(msg));
  }

  private handleCancelJob(msg: RelayCancelJobMsg): void {
    if (this.boardTickets.cancel(msg) || this.jobRunner.cancelJob(msg)) return;
    // Nothing running: a cancel for a finished ticket means the platform is
    // done with it — drop its local state now (unsaved work is kept).
    if (ticketTracker.get(msg.ticketId)?.status === "done") {
      void this.cleanupTickets({ retentionMs: 0, only: [msg.ticketId] });
    }
  }

  private handleStartPlanning(msg: RelayStartPlanningMsg): void {
    const instructions = this.mergeInstructions(msg.sessionId, msg.systemInstructions);
    const mapped = mapStartPlanning(msg, ticketTracker.get(msg.ticketId), instructions, Date.now());
    this.runJobSafely("handleStartPlanning", () => this.jobRunner.runJob(mapped.msg, mapped.options));
  }

  private handleStartInteractivePlanning(msg: RelayStartInteractivePlanningMsg): void {
    const instructions = this.mergeInstructions(msg.sessionId, msg.systemInstructions);
    const mapped = mapStartInteractivePlanning(msg, ticketTracker.get(msg.ticketId), instructions, Date.now());
    this.runJobSafely("handleStartInteractivePlanning", () => this.jobRunner.runJob(mapped.msg, mapped.options));
  }

  private handleStartImplementation(msg: RelayStartImplementationMsg): void {
    const instructions = this.mergeInstructions(msg.sessionId, msg.systemInstructions);
    const mapped = mapStartImplementation(msg, ticketTracker.get(msg.ticketId), instructions, Date.now());
    this.runJobSafely("handleStartImplementation", () => this.jobRunner.runJob(mapped.msg, mapped.options));
  }

  private handleRequestChanges(msg: RelayRequestChangesMsg): void {
    debugLog(`relay: request changes ticket=${msg.ticketId} session=${msg.sessionId}`);
    this.runJobSafely("handleRequestChanges", () => this.jobRunner.requestChanges(msg));
  }

  // -------------------------------------------------------------------------
  // E2E key exchange handlers
  // -------------------------------------------------------------------------

  private async handleViewerPublicKey(
    sessionId: string,
    viewerId: string,
    peerPubKeyBase64: string,
    readonly: boolean,
  ): Promise<void> {
    const tracked = this.trackedSessions.get(sessionId);
    if (!tracked?.keyPair || !tracked.sck) {
      debugLog(`relay: viewer key for ${sessionId} but no E2E state`);
      return;
    }

    try {
      setSessionEncryptionStatus(sessionId, "key-exchange");

      const peerPubKey = await importPeerPublicKey(peerPubKeyBase64);
      const { kek, salt } = await deriveKeyEncryptionKey(
        tracked.keyPair.privateKey,
        peerPubKey,
        tracked.keyPair.publicKeyBase64,
        peerPubKeyBase64,
      );

      // Wrap the SCK the session has once the wrap is done (a rotation may replace it meanwhile)
      const wrappedKey = await wrapForCurrentKey(tracked, kek);
      if (wrappedKey === null) return;
      // Sharing may have been turned off while the key was being derived.
      if (!mayShareKeyWith(readonly, teamSharingClaim().shareTerminalWithTeam)) return;

      recordViewerKey(tracked, viewerId, { kek, salt, keyDelivered: true }, readonly);

      // Send wrapped SCK + salt to viewer (via relay)
      this.send({
        type: "cli_wrapped_key",
        sessionId,
        viewerId,
        wrappedKey,
        salt,
      });

      debugLog(`relay: delivered wrapped SCK to viewer ${viewerId} for ${sessionId}`);
      setSessionEncryptionStatus(sessionId, "active");

      // Send replay buffer encrypted for the new viewer
      await this.sendEncryptedReplay(tracked);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      debugLog(`relay: key exchange failed for viewer ${viewerId}: ${message}`);
    }
  }

  private async handleEncryptedInput(
    sessionId: string,
    viewerId: string,
    encryptedData: string,
  ): Promise<void> {
    const shareMode = settingsStore.getState().config.relay.defaultShareMode;
    if (shareMode === "read-only") {
      debugLog(`relay: ignoring encrypted input for ${sessionId} (read-only mode)`);
      return;
    }

    if (!this.inputLimiter.allow(viewerId)) {
      debugLog(`relay: rate limited encrypted input from ${viewerId}`);
      return;
    }

    const tracked = this.trackedSessions.get(sessionId);
    if (!tracked?.sck) {
      debugLog(`relay: encrypted input for ${sessionId} but no SCK`);
      return;
    }

    const session = getSessionInstance(sessionId);
    if (!session) return;

    try {
      const plaintext = await decryptData(encryptedData, tracked.sck);
      session.scrollToBottom();
      session.write(plaintext.toString("utf-8"));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      debugLog(`relay: failed to decrypt input from ${viewerId}: ${message}`);
      // Silently drop — never crash
    }
  }

  private cleanupViewerCrypto(sessionId: string, viewerId: string): void {
    const tracked = this.trackedSessions.get(sessionId);
    if (tracked) {
      tracked.viewerKeys.delete(viewerId);
    }
  }

  // -------------------------------------------------------------------------
  // Encrypted PTY data sending
  // -------------------------------------------------------------------------

  private async sendPtyData(tracked: TrackedSession, rawData: string): Promise<void> {
    if (tracked.sck) {
      await tracked.outbox.sendLive(rawData);
    } else if (this.e2eEnabled) {
      // E2E is enabled but no SCK — key generation must have failed.
      // Do NOT send plaintext — drop the data and flag the failure.
      debugLog(`relay: dropping PTY data for ${tracked.sessionId} — E2E enabled but no SCK`);
      setSessionEncryptionStatus(tracked.sessionId, "failed");
    } else {
      // Plaintext is intentionally allowed (e2eEncryption: false in config)
      const base64 = Buffer.from(rawData, "utf-8").toString("base64");
      this.send({
        type: "cli_pty_data",
        sessionId: tracked.sessionId,
        data: base64,
      });

      // Sample 1 in 100 to avoid event flood
      if (Math.random() < 0.01) {
        trackCliEvent("cli_pty_data_sent", {
          sessionId: tracked.sessionId,
          dataLenBytes: rawData.length,
          encrypted: false,
          encryptMs: 0,
        });
      }
    }
  }

  private sendEncryptedReplay(tracked: TrackedSession): Promise<void> {
    if (!tracked.sck) return Promise.resolve();
    return this.replayCoalescer.request(tracked, () =>
      tracked.outbox.sendReplay(this.replayChunks(tracked.sessionId)),
    );
  }

  private replayChunks(sessionId: string): string[] {
    const snapshot = snapshotOf(getSessionInstance(sessionId));
    return snapshot === null ? this.replayBuffer.get(sessionId) : chunkSnapshot(snapshot);
  }

  // -------------------------------------------------------------------------
  // Session tracking — watch appStore for session add/remove
  // -------------------------------------------------------------------------

  private async watchSessions(): Promise<void> {
    let prevIdList = appStore.getState().sessions.map((s) => s.id);

    // Track existing sessions
    for (const s of appStore.getState().sessions) {
      await this.trackSession(s.id);
    }

    // Before the subscription below, so a summary leaves ahead of cli_unregister_session.
    startSessionSummaries((msg) => this.send(msg));

    this.storeUnsub = appStore.subscribe((state, prevState) => {
      // Skip if session list reference unchanged (status/metadata-only updates)
      if (state.sessions === prevState.sessions) return;

      const currentIdList = state.sessions.map((s) => s.id);

      // A session that became the orchestrator, or learned its parent, job or
      // ticket after it was created, is registered again with its lineage.
      for (const s of state.sessions) {
        const known = this.registeredLineage.get(s.id);
        if (known !== undefined && known !== lineageKey(this.lineageFor(s))) this.registerSession(s.id);
      }
      this.liveWork.sessionsChanged();

      // Fast path: same length and same IDs in order → no add/remove
      if (
        currentIdList.length === prevIdList.length &&
        currentIdList.every((id, i) => id === prevIdList[i])
      ) {
        return;
      }

      const prevIds = new Set(prevIdList);
      const currentIds = new Set(currentIdList);

      // New sessions
      for (const id of currentIds) {
        if (!prevIds.has(id)) {
          // Register immediately so the session appears in the browser right away
          this.registerSession(id);
          // Then track async for E2E crypto and PTY data streaming
          this.trackSession(id).then(() => {
            // Guard: session may have been removed while trackSession was pending
            if (!this.trackedSessions.has(id)) return;
            // Re-register with public key once E2E keys are generated
            const tracked = this.trackedSessions.get(id);
            if (tracked?.keyPair) {
              this.registerSession(id);
            }
          }).catch((err) => {
            debugLog(`relay: trackSession failed for ${id}: ${err instanceof Error ? err.message : String(err)}`);
          });
        }
      }

      // Removed sessions
      for (const id of prevIds) {
        if (!currentIds.has(id)) {
          const tracked = this.trackedSessions.get(id);
          if (tracked) {
            this.untrackSession(tracked);
            this.trackedSessions.delete(id);
          }
          this.replayBuffer.remove(id);
          this.registeredLineage.delete(id);
          this.answerLimiter.removeKey(id);
          setSessionEncryptionStatus(id, "none");
          this.send({ type: "cli_unregister_session", sessionId: id });
          this.relaySessionIds.forget(id);
        }
      }

      prevIdList = currentIdList;
    });
  }

  private async trackSession(sessionId: string): Promise<void> {
    if (this.trackedSessions.has(sessionId)) return;

    const session = getSessionInstance(sessionId);
    if (!session) return;

    // Generate crypto state if E2E enabled
    let keyPair: SessionKeyPair | null = null;
    let sck: SessionContentKey | null = null;

    if (this.e2eEnabled) {
      try {
        keyPair = await generateSessionKeyPair();
        sck = await generateSessionContentKey();
        debugLog(`relay: generated E2E keys for session ${sessionId}`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        debugLog(`relay: CRITICAL: E2E key generation failed: ${message}`);
        setSessionEncryptionStatus(sessionId, "failed");
        return; // Abort — do not stream data without E2E
      }
    }

    const tracked: TrackedSession = {
      sessionId,
      rawDataUnsub: null,
      statusUnsub: null,
      keyPair,
      sck,
      viewerKeys: new Map(),
      keyGivenToReadonly: false,
      encryptSeq: 0,
      outbox: createPtyOutbox({
        stream: () => tracked,
        sendLive: (msg) => this.sendLiveOrResync(tracked, msg),
        sendReplay: (msg) => this.sendNow(msg),
        onError: (err) => debugLog(`relay: encrypt PTY data failed: ${err instanceof Error ? err.message : String(err)}`),
        onEncrypted: (encryptMs, plaintext) => samplePtyTelemetry(sessionId, plaintext.length, encryptMs),
      }),
      metadataTimer: null,
    };

    // Stream raw PTY data to relay
    tracked.rawDataUnsub = session.onRawData((data: string) => {
      this.replayBuffer.push(sessionId, data);
      this.sendPtyData(tracked, data);
    });

    // Forward status changes (with detailed fields when available)
    const onStatus = (status: string) => {
      const detailed = session.detailedStatus;
      const msg: import("./relay-protocol.js").CliSessionStatusMsg = {
        type: "cli_session_status",
        sessionId,
        status,
      };
      if (detailed && "detail" in detailed) {
        msg.detailedState = detailed.state;
        msg.detailedDetail = (detailed as { detail: string }).detail;
      } else if (detailed) {
        msg.detailedState = detailed.state;
      }
      if (session.currentTool) {
        msg.currentTool = session.currentTool;
      }
      this.send(msg);
    };
    session.on("status", onStatus);
    // Detail changes within one status (thinking → tool use → writing) are forwarded too.
    const onDetailChange = () => onStatus(session.status);
    session.on("detail_change", onDetailChange);

    // Forward metadata changes (throttled — every 10s max)
    let lastMetadataSend = 0;
    const sendMetadata = () => {
      const data = sessionMetadataStore.get(sessionId);
      if (!data) return;
      this.send(sessionMetadataMessage(sessionId, data, settingsStore.getState().config.ui.showCost));
      lastMetadataSend = Date.now();
    };
    const onMetadata = () => {
      const now = Date.now();
      if (now - lastMetadataSend >= 10_000) {
        sendMetadata();
      } else if (!tracked.metadataTimer) {
        tracked.metadataTimer = setTimeout(() => {
          tracked.metadataTimer = null;
          sendMetadata();
        }, 10_000 - (now - lastMetadataSend));
      }
    };
    session.on("metadata", onMetadata);
    const detachAttention = this.liveWork.attach(sessionId, session);

    tracked.statusUnsub = () => {
      detachAttention();
      session.removeListener("status", onStatus);
      session.removeListener("detail_change", onDetailChange);
      session.removeListener("metadata", onMetadata);
      if (tracked.metadataTimer) {
        clearTimeout(tracked.metadataTimer);
        tracked.metadataTimer = null;
      }
    };

    this.trackedSessions.set(sessionId, tracked);
  }

  private untrackSession(tracked: TrackedSession): void {
    this.viewerAccess.forgetSession(tracked.sessionId);
    if (tracked.rawDataUnsub) {
      tracked.rawDataUnsub();
      tracked.rawDataUnsub = null;
    }
    if (tracked.statusUnsub) {
      tracked.statusUnsub();
      tracked.statusUnsub = null;
    }
    // Zero out raw key material before clearing references
    if (tracked.sck?.rawBytes) {
      tracked.sck.rawBytes.fill(0);
    }
    tracked.keyPair = null;
    tracked.sck = null;
    tracked.viewerKeys.clear();
    setSessionEncryptionStatus(tracked.sessionId, "none");
  }

  // -------------------------------------------------------------------------
  // Session registration — send current sessions to relay
  // -------------------------------------------------------------------------

  /** Lineage sent with cli_register_session (kind, parent, job, ticket, driver, agent label, runner). */
  private lineageFor(session: LineageSession) {
    return sessionLineage(session, {
      runnerId: ticketTracker.getRunnerId(),
      trackedTicketId: ticketTracker.getTicketForSession(session.id),
      driverDisplayName: getDriver(session.driverName)?.displayName,
    });
  }

  private registerAllSessions(): void {
    for (const s of appStore.getState().sessions) {
      this.registerSession(s.id);
    }
  }

  /** Another user holds this id on the relay: register again under a fresh random id, or stay local after repeated refusals. */
  private handleRegisterRefused(sessionId: string): void {
    // eslint-disable-next-line functional/immutable-data -- edge registry of the relay connection: lineage last registered per session
    this.registeredLineage.delete(sessionId);
    if (retryRefusedRegistration(this.relaySessionIds, sessionId, debugLog)) this.registerSession(sessionId);
    else this.refusedSessions = new Set([...this.refusedSessions, sessionId]);
  }

  private registerSession(sessionId: string): void {
    if (this.refusedSessions.has(sessionId)) return;
    const sessionState = appStore.getState().sessions.find((s) => s.id === sessionId);
    const instance = getSessionInstance(sessionId);
    if (!sessionState || !instance) return;

    const tracked = this.trackedSessions.get(sessionId);
    const lineage = this.lineageFor(sessionState);
    this.registeredLineage.set(sessionId, lineageKey(lineage));

    this.send({
      type: "cli_register_session",
      sessionId,
      driverName: sessionState.driverName,
      displayName: sessionState.displayName,
      cwd: sessionState.cwd,
      status: sessionState.status,
      cols: instance.cols,
      rows: instance.rows,
      publicKey: tracked?.keyPair?.publicKeyBase64,
      interactive: sessionState.interactive,
      command: sessionState.command,
      ...lineage,
      ...workspaceClaim(),
      ...teamSharingClaim(),
    });
    this.liveWork.afterRegister(sessionId);

    // Send metadata if available (e.g. on reconnect)
    const meta = sessionMetadataStore.get(sessionId);
    if (meta) this.send(sessionMetadataMessage(sessionId, meta));
  }

  // -------------------------------------------------------------------------
  // Heartbeat
  // -------------------------------------------------------------------------

  private startHeartbeat(): void {
    this.clearHeartbeat();
    // We respond to server pings. Reset the pong timer on each ping.
    this.resetPongTimer();
  }

  private resetPongTimer(): void {
    if (this.pongTimer) clearTimeout(this.pongTimer);
    this.pongTimer = setTimeout(() => {
      debugLog("relay: no ping from relay — connection dead");
      if (this.ws) {
        this.ws.close(4000, "Ping timeout");
      }
    }, PING_INTERVAL_MS + PONG_TIMEOUT_MS);
  }

  private clearHeartbeat(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  // -------------------------------------------------------------------------
  // Proactive token refresh
  // -------------------------------------------------------------------------

  private scheduleTokenRefresh(minDelayMs = 0): void {
    this.clearTokenRefreshTimer();

    const token = settingsStore.getState().config.relay.authToken;
    if (!token) return;

    const exp = getTokenExpiry(token);
    if (!exp) return;

    // Refresh 5 minutes before expiry
    const refreshAt = (exp * 1000) - (5 * 60 * 1000);
    const delay = Math.max(refreshAt - Date.now(), minDelayMs);

    if (delay <= 0) {
      // Token is already close to expiry — refresh immediately
      debugLog("relay: token near expiry, refreshing now");
      this.performProactiveRefresh();
      return;
    }

    debugLog(`relay: scheduling token refresh in ${Math.round(delay / 1000 / 60)}m`);
    this.tokenRefreshTimer = setTimeout(() => {
      this.tokenRefreshTimer = null;
      this.performProactiveRefresh();
    }, delay);
  }

  private async performProactiveRefresh(): Promise<void> {
    debugLog("relay: proactive token refresh...");
    const result = await refreshAuthTokenDetailed();
    if (result.ok) {
      // The relay checks the token only when a connection is opened, so the
      // open connection stays as it is; the new token is for the next
      // reconnect. (Closing here cut every viewer off once an hour.)
      debugLog("relay: token refreshed proactively");
      this.tokenRefreshRetries = 0;
      this.scheduleTokenRefresh(30_000);
      return;
    }
    if (result.reason !== "network") {
      // Only a new login helps; the reconnect loop notices one (connect()).
      debugLog(`relay: proactive token refresh not possible (${result.reason})`);
      this.tokenRefreshRetries = 0;
      this.markSessionDead(settingsStore.getState().config.relay.authToken);
      return;
    }
    // The server could not be reached (asleep, offline). Keep trying: every
    // minute at first, then every five, for as long as the client runs.
    this.tokenRefreshRetries++;
    const delay =
      this.tokenRefreshRetries < RelayClient.MAX_TOKEN_REFRESH_RETRIES ? 60_000 : 5 * 60_000;
    debugLog(`relay: proactive token refresh failed (attempt ${this.tokenRefreshRetries}), retrying in ${delay / 1000}s`);
    this.tokenRefreshTimer = setTimeout(() => {
      this.tokenRefreshTimer = null;
      this.performProactiveRefresh();
    }, delay);
  }

  private clearTokenRefreshTimer(): void {
    if (this.tokenRefreshTimer) {
      clearTimeout(this.tokenRefreshTimer);
      this.tokenRefreshTimer = null;
    }
  }

  // -------------------------------------------------------------------------
  // Reconnection with exponential backoff
  // -------------------------------------------------------------------------

  private scheduleReconnect(): void {
    this.clearReconnectTimer();

    const delays = [1000, 2000, 4000, 8000, 16000, 30000];
    const delay = delays[Math.min(this.reconnectAttempt, delays.length - 1)] ?? 30000;
    this.reconnectAttempt++;

    debugLog(`relay: reconnecting in ${delay}ms (attempt ${this.reconnectAttempt})`);
    if (this.deadAuthToken) {
      setRelayConnectionStatus("error", "Signed out", this.reconnectAttempt);
    } else {
      setRelayConnectionStatus("connecting", undefined, this.reconnectAttempt);
    }
    if (!this.deadAuthToken) {
      trackCliEvent("cli_relay_reconnect", {
        attempt: this.reconnectAttempt,
        delayMs: delay,
      });
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.shouldReconnect) {
        this.connect();
      }
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  // -------------------------------------------------------------------------
  // Send helper
  // -------------------------------------------------------------------------

  /** A team-sharing setting changed: re-register; if terminals are no longer shared, rotate keys away from read-only viewers. */
  public resendTeamSharing(): void {
    this.registerAllSessions();
    if (teamSharingClaim().shareTerminalWithTeam) return;
    rotateKeysAwayFromTeammates({
      sessions: [...this.trackedSessions.values()],
      isDropped: (sessionId, viewerId) => this.viewerAccess.isReadonly(sessionId, viewerId),
      send: (msg) => this.send(msg),
      log: debugLog,
      isTracked: (tracked) => this.trackedSessions.get(tracked.sessionId) === tracked,
      resendReplay: (tracked) => this.sendEncryptedReplay(tracked),
    });
  }

  public sendUserSettings(worktreeDefaults: Partial<{ planning: boolean; interactivePlanning: boolean; implementation: boolean }>): void {
    this.send({
      type: "cli_set_user_settings",
      worktreeDefaults,
    });
  }

  private send(msg: CliToRelayMsg): void {
    // Backpressure: drop PTY data if buffer is backing up
    if (
      (msg.type === "cli_pty_data" || msg.type === "cli_encrypted_pty_data") &&
      isBackedUp(this.ws?.bufferedAmount ?? 0)
    ) {
      return;
    }
    this.sendNow(msg);
  }

  private sendLiveOrResync(tracked: TrackedSession, msg: CliToRelayMsg): void {
    if (isBackedUp(this.ws?.bufferedAmount ?? 0)) {
      this.backpressureResync.dropped(tracked);
      return;
    }
    this.sendNow(msg);
  }

  private sendNow(msg: CliToRelayMsg): void {
    if (!this.ws || this.ws.readyState !== 1 /* OPEN */) return;

    try {
      this.ws.send(JSON.stringify(toRelaySessionIds(msg, this.relaySessionIds)));
    } catch {
      debugLog("relay: send error");
    }
  }
}
