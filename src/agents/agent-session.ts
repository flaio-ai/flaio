import { randomUUID } from "node:crypto";
import { newSessionIdSuffix } from "../relay/relay-session-ids.js";
import { EventEmitter } from "node:events";
import type * as Sentry from "@sentry/node";
import { PtyManager } from "../terminal/pty-manager.js";
import { XtermBridge, type TerminalModes } from "../terminal/xterm-bridge.js";
import type { RowSelection, SelectionUnit } from "../terminal/selection.js";
import { ScreenBuffer, type ScreenContent } from "../terminal/screen-buffer.js";
import type { BaseDriver, AgentStatus, TicketSpawnConfig, TicketSpawnOptions } from "./drivers/base-driver.js";
import { SidebandReceiver } from "./sideband/sideband-receiver.js";
import {
  resolveFromClaudeHook,
  resolveFromGeminiHook,
  resolveFromCopilotHook,
  resolveFromGeminiOscTitle,
  extractOscTitle,
  isSameDetailedStatus,
  type DetailedStatus,
  type ResolvedStatus,
  type HookEvent,
} from "./sideband/status-resolver.js";
import { polledStatusChange, statusToDetailed, STATUS_POLL_INTERVAL_MS } from "./status-poll.js";
import { sessionMetadataStore, type SessionMetadata } from "./session-metadata.js";
import { recordAgentActivity, removeSessionActivity } from "../store/agent-activity-store.js";
import { AttentionTracker, type AnswerResult } from "./attention/tracker.js";
import type { AttentionResolution, SessionAttention } from "../contracts/live-sessions.js";
import { trackCliEvent, startSpanAsync, startTransaction } from "../analytics/index.js";

const HOOK_RESOLVERS: Record<string, (event: HookEvent) => ResolvedStatus | null> = {
  claude: resolveFromClaudeHook,
  gemini: resolveFromGeminiHook,
  copilot: resolveFromCopilotHook,
};

let nextId = 1;

/**
 * A new session id: a counter for people, then 128 random bits. The relay
 * keys sessions by id across all users and refuses an id someone else holds,
 * so an id must not be guessable from another one (teammates see them):
 * each session gets its own random part, not one per process.
 */
export function newAgentSessionId(n: number): string {
  return `session-${n}-${newSessionIdSuffix()}`;
}

/** Extras for the spawn of a session without a ticket (team memory: Flaio MCP config, system prompt). */
export interface SessionSpawnExtras {
  mcpConfigPath?: string;
  settingsPath?: string;
  appendSystemPrompt?: string;
  /** Called once when the session is killed, or when the spawn fails. */
  dispose?: () => void;
}

export type SessionSpawnExtender = (session: {
  id: string;
  cwd: string;
  driver: BaseDriver;
  mode: "interactive" | "print";
}) => SessionSpawnExtras | null;

let sessionSpawnExtender: SessionSpawnExtender | null = null;

/**
 * Seam for src/memory: called by start() (not by ticket runs, resume or
 * continue) to add extras to the spawn of a plain session. One extender.
 */
export function setSessionSpawnExtender(extender: SessionSpawnExtender | null): void {
  sessionSpawnExtender = extender;
}

/** Agent CLI session identity reported by the agent itself (hooks / status line). */
/** Where the agent's cursor is, and whether the terminal view should draw it. */
export interface CursorState {
  x: number;
  y: number;
  visible: boolean;
}

export interface AgentSessionInfo {
  /** The agent CLI's own session id (e.g. Claude Code session UUID). */
  agentSessionId?: string;
  transcriptPath?: string;
}

/** Pull session_id / transcript_path out of a raw hook payload. */
function agentInfoFromHookRaw(raw: Record<string, unknown> | undefined): AgentSessionInfo {
  if (!raw) return {};
  const info: AgentSessionInfo = {};
  const id = raw.session_id ?? raw.sessionId;
  const transcript = raw.transcript_path ?? raw.transcriptPath;
  if (typeof id === "string" && id) info.agentSessionId = id;
  if (typeof transcript === "string" && transcript) info.transcriptPath = transcript;
  return info;
}

export class AgentSession extends EventEmitter {
  /**
   * Session id (`session-N-<process tag>`), unique across Flaio processes: the
   * UI, the MCP tools, the portal and relay session registration use it.
   */
  readonly id: string;
  /**
   * Globally unique id of this session, created with it. Used where a session
   * is recorded outside this process (the session summary sent to the
   * platform), because `id` starts again at session-1 on every Flaio run.
   */
  readonly reportId: string = randomUUID();
  readonly driverName: string;
  readonly cwd: string;

  private pty: PtyManager;
  private xterm: XtermBridge;
  private screenBuffer: ScreenBuffer;
  private _status: AgentStatus = "idle";
  private _detailedStatus: DetailedStatus = { state: "idle" };
  private _currentTool: string | undefined;
  private recentOutput = "";
  private lastOutputTime = 0;
  private statusCheckTimer: ReturnType<typeof setInterval> | null = null;

  private sideband: SidebandReceiver;
  /** True once first hook event is received — hooks take priority over PTY polling. */
  private sidebandActive = false;
  /** Timestamp of the last hook event received. */
  private lastHookTime = 0;
  /** Timestamp of the last status change — used for hysteresis in PTY polling. */
  private lastStatusChangeTime = 0;

  /** Last agent session identity seen on the sideband (deduplicates "agent_session_info"). */
  private _agentInfo: AgentSessionInfo = {};

  // Analytics
  private sessionSpan: Sentry.Span | null = null;
  private sessionStartTime: number | null = null;

  /**
   * What the session needs from a person (questions, approvals). Claude Code
   * sessions are read from their hooks; other drivers from status changes and
   * the screen. Emits "attention" with the open set.
   */
  private readonly attention: AttentionTracker;

  /** Cleanup of the spawn extras (see setSessionSpawnExtender). */
  private disposeSpawnExtras: (() => void) | null = null;

  constructor(
    private driver: BaseDriver,
    options: { cwd: string; cols?: number; rows?: number; scrollback?: number },
  ) {
    super();
    this.id = newAgentSessionId(nextId++);
    this.driverName = driver.name;
    this.cwd = options.cwd;

    const cols = options.cols ?? 120;
    const rows = options.rows ?? 40;

    this.pty = new PtyManager();
    this.xterm = new XtermBridge(cols, rows, options.scrollback);
    this.screenBuffer = new ScreenBuffer(30);
    this.sideband = new SidebandReceiver(this.id);
    this.attention = new AttentionTracker({ driverName: driver.name });
    this.attention.on("change", (list: SessionAttention[], resolved: AttentionResolution[]) =>
      this.emit("attention", list, resolved),
    );

    // Wire PTY output → xterm → screen buffer + OSC parsing
    this.pty.on("data", (data) => {
      // Synchronous write — buffer is immediately up-to-date for grid extraction.
      // If sync flush isn't available (xterm internals changed), the write is still
      // queued and markDirty fires optimistically; the screen buffer's interval
      // will pick up the data on the next tick.
      this.xterm.writeSync(data);
      this.screenBuffer.markDirty();
      this.recentOutput += data;
      this.lastOutputTime = Date.now();
      // Keep only last 2000 chars for status detection
      if (this.recentOutput.length > 2000) {
        this.recentOutput = this.recentOutput.slice(-1000);
      }
      this.emit("raw_data", data);

      // Gemini OSC title parsing (priority 2)
      if (this.driverName === "gemini" && !this.sidebandActive) {
        const title = extractOscTitle(data);
        if (title) {
          const resolved = resolveFromGeminiOscTitle(title);
          if (resolved) {
            this.applyResolvedStatus(resolved);
          }
        }
      }
    });

    this.pty.on("exit", (code, signal) => {
      this.stopStatusChecking();

      // End session span and track exit
      this.sessionSpan?.end();
      trackCliEvent("cli_session_exited", {
        driver: this.driverName,
        exitCode: code,
        durationMs: this.sessionStartTime ? Date.now() - this.sessionStartTime : undefined,
      });

      this.setStatus("exited");
      this.attention.clear();
      this._detailedStatus = { state: "exited" };
      this._currentTool = undefined;
      this.emit("detailed_status", this._detailedStatus, undefined);
      this.emit("exit", code, signal);
    });

    this.screenBuffer.onChange((content) => {
      this.emit("content", content, this.getCursorState());
    });

    // Wire sideband hook events (priority 1)
    this.sideband.on("hook", (event: HookEvent) => {
      const prevStatus = this._status;
      this.sidebandActive = true;
      this.lastHookTime = Date.now();
      this.noteAgentInfo(agentInfoFromHookRaw(event.raw));
      const resolver = HOOK_RESOLVERS[this.driverName] ?? resolveFromClaudeHook;
      const resolved = resolver(event);
      if (resolved) this.applyResolvedStatus(resolved);
      if (this.driverName === "claude") this.attention.onHook(event);
      if (this.driverName === "claude") recordAgentActivity(this.id, event);

      if (resolved && resolved.agentStatus !== prevStatus) {
        trackCliEvent("cli_status_transition", {
          driver: this.driverName,
          from: prevStatus,
          to: resolved.agentStatus,
          source: "sideband_hook",
          toolName: resolved.toolName,
        });
      }
    });

    // Wire sideband metadata events
    this.sideband.on("metadata", (metadata: SessionMetadata) => {
      sessionMetadataStore.update(this.id, metadata);
      this.noteAgentInfo({ agentSessionId: metadata.sessionId, transcriptPath: metadata.transcriptPath });
      this.emit("metadata", metadata);
    });
  }

  get status(): AgentStatus {
    return this._status;
  }

  get detailedStatus(): DetailedStatus {
    return this._detailedStatus;
  }

  get currentTool(): string | undefined {
    return this._currentTool;
  }

  /** Open attention items (questions, approvals), oldest first. */
  get openAttention(): SessionAttention[] {
    return this.attention.list();
  }

  /** Answer an open attention item (from the web): typed into the agent's terminal. */
  answerAttention(requestId: string, answer: unknown): Promise<AnswerResult> {
    return this.attention.answer(requestId, answer, this);
  }

  /** Agent CLI session id / transcript path as last reported by the agent. */
  get agentInfo(): AgentSessionInfo {
    return { ...this._agentInfo };
  }

  /** Merge newly seen agent identity and emit "agent_session_info" when it changed. */
  private noteAgentInfo(info: AgentSessionInfo): void {
    const next: AgentSessionInfo = {
      agentSessionId: info.agentSessionId || this._agentInfo.agentSessionId,
      transcriptPath: info.transcriptPath || this._agentInfo.transcriptPath,
    };
    if (
      next.agentSessionId === this._agentInfo.agentSessionId &&
      next.transcriptPath === this._agentInfo.transcriptPath
    ) {
      return;
    }
    this._agentInfo = next;
    this.emit("agent_session_info", { ...next });
  }

  get pid(): number | null {
    return this.pty.pid;
  }

  get cols(): number {
    return this.xterm.cols;
  }

  get rows(): number {
    return this.xterm.rows;
  }

  private setStatus(status: AgentStatus): void {
    if (this._status === status) return;
    this._status = status;
    this.lastStatusChangeTime = Date.now();
    // Claude Code describes its prompts in hooks; everything else is read off the screen.
    if (this.driverName !== "claude" || !this.sidebandActive) {
      this.attention.onStatus(status, () => this.xterm.extractPlainText(200));
    }
    this.emit("status", status);
  }

  /**
   * Apply a hook- or poll-derived status. "exited" is final: only the PTY
   * exit (or kill) sets it. "detailed_status" goes out every time (the app
   * store clears its permission guard on it); "detail_change" only when the
   * detail or tool moved within the same status, for listeners that otherwise
   * follow "status" alone.
   */
  private applyResolvedStatus(resolved: ResolvedStatus): void {
    if (this._status === "exited") return;

    const sameStatus = resolved.agentStatus === this._status;
    const detailMoved =
      !isSameDetailedStatus(resolved.detailed, this._detailedStatus) || resolved.toolName !== this._currentTool;
    this._currentTool = resolved.toolName;
    this._detailedStatus = resolved.detailed;
    this.setStatus(resolved.agentStatus);
    this.emit("detailed_status", resolved.detailed, resolved.toolName);
    if (sameStatus && detailMoved) this.emit("detail_change", resolved.detailed, resolved.toolName);
  }

  async start(options?: {
    prompt?: string;
    mode?: "interactive" | "print";
    allowedTools?: string[];
    model?: string;
    /** false = spawn without the session spawn extras (a caller that brings its own MCP config). */
    spawnExtras?: boolean;
  }): Promise<void> {
    this.sessionSpan = startTransaction("agent-session", "session.lifecycle");
    this.sessionStartTime = Date.now();
    this.setStatus("starting");

    // Start sideband before spawning so the temp dir is ready
    await startSpanAsync("sideband.start", "session.setup", () => this.sideband.start());

    const extras = options?.spawnExtras === false ? null : this.resolveSpawnExtras(options?.mode ?? "interactive");
    try {
      const config = this.driver.buildSpawnArgs({
        cwd: this.cwd,
        prompt: options?.prompt,
        mode: options?.mode,
        allowedTools: options?.allowedTools,
        model: options?.model,
        ...(extras?.mcpConfigPath ? { mcpConfigPath: extras.mcpConfigPath } : {}),
        ...(extras?.settingsPath ? { settingsPath: extras.settingsPath } : {}),
        ...(extras?.appendSystemPrompt ? { appendSystemPrompt: extras.appendSystemPrompt } : {}),
      });

      this.pty.spawn({
        command: config.command,
        args: config.args,
        cwd: this.cwd,
        env: { ...config.env, ...this.sideband.getSpawnEnv() },
        // The user's own session: may keep the provider key its driver needs.
        inheritSecretEnv: this.driver.inheritedSecretEnv,
        cols: this.xterm.cols,
        rows: this.xterm.rows,
      });
    } catch (err) {
      this.releaseSpawnExtras();
      throw err;
    }

    this.screenBuffer.start(() => this.xterm.extractGrid());
    this.startStatusChecking();
    this.setStatus("running");

    trackCliEvent("cli_session_spawned", {
      driver: this.driverName,
      mode: options?.mode ?? "interactive",
      model: options?.model,
    });
  }

  /**
   * Spawn the agent for a ticket job via the driver's buildTicketSpawnArgs
   * (preset session id / resume / permission mode / MCP config). Returns the
   * spawn config so callers know the agent session id up front when possible.
   */
  async startTicket(
    options: Omit<TicketSpawnOptions, "cwd">,
    extraEnv?: Record<string, string>,
  ): Promise<TicketSpawnConfig> {
    this.sessionSpan = startTransaction("agent-session", "session.lifecycle");
    this.sessionStartTime = Date.now();
    this.setStatus("starting");

    await startSpanAsync("sideband.start", "session.setup", () => this.sideband.start());

    const config = this.driver.buildTicketSpawnArgs({ ...options, cwd: this.cwd });

    this.pty.spawn({
      command: config.command,
      args: config.args,
      cwd: this.cwd,
      env: { ...config.env, ...extraEnv, ...this.sideband.getSpawnEnv() },
      // Job agents on untrusted workspaces never inherit provider keys.
      inheritSecretEnv: options.untrustedWorkspace ? [] : this.driver.inheritedSecretEnv,
      cols: this.xterm.cols,
      rows: this.xterm.rows,
    });

    this.screenBuffer.start(() => this.xterm.extractGrid());
    this.startStatusChecking();
    this.setStatus("running");

    trackCliEvent("cli_session_spawned", {
      driver: this.driverName,
      mode: options.print ? "print" : "interactive",
      model: options.model ?? undefined,
    });

    return config;
  }

  /** Ask the registered extender for spawn extras; a failing extender never blocks the session. */
  private resolveSpawnExtras(mode: "interactive" | "print"): SessionSpawnExtras | null {
    if (!sessionSpawnExtender) return null;
    try {
      const extras = sessionSpawnExtender({ id: this.id, cwd: this.cwd, driver: this.driver, mode });
      this.disposeSpawnExtras = extras?.dispose ?? null;
      return extras;
    } catch {
      return null;
    }
  }

  private releaseSpawnExtras(): void {
    const dispose = this.disposeSpawnExtras;
    this.disposeSpawnExtras = null;
    try {
      dispose?.();
    } catch {
      // best effort
    }
  }

  async resume(sessionId: string, prompt?: string): Promise<void> {
    this.setStatus("starting");

    await this.sideband.start();

    const config = this.driver.buildResumeArgs({
      cwd: this.cwd,
      sessionId,
      prompt,
    });

    this.pty.spawn({
      command: config.command,
      args: config.args,
      cwd: this.cwd,
      env: { ...config.env, ...this.sideband.getSpawnEnv() },
      // The user's own session: may keep the provider key its driver needs.
      inheritSecretEnv: this.driver.inheritedSecretEnv,
      cols: this.xterm.cols,
      rows: this.xterm.rows,
    });

    this.screenBuffer.start(() => this.xterm.extractGrid());
    this.startStatusChecking();
    this.setStatus("running");
  }

  async continueSession(): Promise<void> {
    this.setStatus("starting");

    await this.sideband.start();

    const config = this.driver.buildContinueArgs({ cwd: this.cwd });

    this.pty.spawn({
      command: config.command,
      args: config.args,
      cwd: this.cwd,
      env: { ...config.env, ...this.sideband.getSpawnEnv() },
      // The user's own session: may keep the provider key its driver needs.
      inheritSecretEnv: this.driver.inheritedSecretEnv,
      cols: this.xterm.cols,
      rows: this.xterm.rows,
    });

    this.screenBuffer.start(() => this.xterm.extractGrid());
    this.startStatusChecking();
    this.setStatus("running");
  }

  write(data: string): void {
    this.pty.write(data);
  }

  resize(cols: number, rows: number): void {
    if (cols === this.xterm.cols && rows === this.xterm.rows) return;
    this.pty.resize(cols, rows);
    this.xterm.resize(cols, rows);
  }

  scroll(lines: number): void {
    this.xterm.scrollLines(lines);
    this.screenBuffer.markDirty();
  }

  scrollToBottom(): void {
    this.xterm.scrollToBottom();
    this.screenBuffer.markDirty();
  }

  // ── Text selection (mouse, in the local TUI) ───────────────────

  beginSelection(row: number, col: number, unit: SelectionUnit): void {
    this.xterm.beginSelection(row, col, unit);
    this.screenBuffer.markDirty();
  }

  dragSelection(row: number, col: number): void {
    this.xterm.dragSelection(row, col);
    this.screenBuffer.markDirty();
  }

  clearSelection(): void {
    if (this.xterm.clearSelection()) this.screenBuffer.markDirty();
  }

  getSelectionText(): string {
    return this.xterm.getSelectionText();
  }

  /** Selected columns per visible row, or null when nothing is selected. */
  getSelectionRows(): (RowSelection | undefined)[] | null {
    return this.xterm.getSelectionRows();
  }

  kill(): void {
    this.stopStatusChecking();
    this.screenBuffer.stop();
    this.pty.removeAllListeners();
    this.pty.kill();
    this.xterm.dispose();
    this.sideband.removeAllListeners();
    this.sideband.stop();
    sessionMetadataStore.remove(this.id);
    removeSessionActivity(this.id);
    this.releaseSpawnExtras();
    this.setStatus("exited");
    this.removeAllListeners();
  }

  getContent(): ScreenContent {
    return this.screenBuffer.getContent();
  }

  pauseScreenBuffer(): void {
    this.screenBuffer.pause();
  }

  resumeScreenBuffer(): void {
    this.screenBuffer.resume();
  }

  getPlainText(maxLines?: number): string[] {
    return this.xterm.extractPlainText(maxLines);
  }

  getCursorPos(): { x: number; y: number } {
    return { x: this.xterm.cursorX, y: this.xterm.cursorY };
  }

  /**
   * Cursor position plus whether it should be drawn: the agent has not hidden
   * it, and the view shows the live screen rather than scrollback.
   */
  getCursorState(): CursorState {
    return {
      x: this.xterm.cursorX,
      y: this.xterm.cursorY,
      visible: this.xterm.cursorVisible && !this.xterm.isScrolledBack,
    };
  }

  /** Terminal modes the agent has set (alternate screen, mouse reporting, ...). */
  getTerminalModes(): TerminalModes {
    return this.xterm.modes;
  }

  getReplaySnapshot(): string {
    return this.xterm.snapshot();
  }

  /** Subscribe to raw PTY data events (for relay streaming). */
  onRawData(listener: (data: string) => void): () => void {
    this.on("raw_data", listener);
    return () => this.removeListener("raw_data", listener);
  }

  private startStatusChecking(): void {
    this.statusCheckTimer = setInterval(() => this.pollStatus(), STATUS_POLL_INTERVAL_MS);
  }

  /** Read the status off the PTY output, for agents without hooks and turns that end without one. */
  private pollStatus(): void {
    const now = Date.now();
    const idleMs = this.lastOutputTime > 0 ? now - this.lastOutputTime : 0;
    const prevStatus = this._status;
    const next = polledStatusChange({
      current: prevStatus,
      detected: this.driver.detectStatus(this.recentOutput, idleMs),
      sidebandActive: this.sidebandActive,
      msSinceHook: now - this.lastHookTime,
      msSinceStatusChange: now - this.lastStatusChangeTime,
    });
    if (next === null) return;

    trackCliEvent("cli_status_transition", {
      driver: this.driverName,
      from: prevStatus,
      to: next,
      idleMs,
      source: "pty_poll",
    });
    this.applyResolvedStatus({ agentStatus: next, detailed: statusToDetailed(next) });
  }

  private stopStatusChecking(): void {
    if (this.statusCheckTimer) {
      clearInterval(this.statusCheckTimer);
      this.statusCheckTimer = null;
    }
  }
}
