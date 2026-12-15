import type {
  IConnector,
  ConnectorStatus,
  PermissionRequest,
  PermissionReply,
  ToolResult,
  SessionNotification,
} from "../connector-interface.js";
import {
  NoticeRateLimiter,
  SenderAllowlist,
  type SenderDecision,
} from "../sender-allowlist.js";

const ALLOW_WORDS = ["allow", "yes", "y", "approve", "ok", "accept"];
const DENY_WORDS = ["deny", "no", "n", "reject", "block"];

export interface SlackConfig {
  botToken: string;
  appToken?: string; // For Socket Mode (xapp- token)
  channelId: string;
  pollInterval?: number;
  timeout?: number;
  /**
   * Slack member ids (e.g. `U012ABCDEF`) allowed to send prompts and answer
   * permission requests. Empty or missing: all human input is ignored.
   */
  allowedUserIds?: readonly string[];
}

/** One "you are not allowed" notice per Slack user per window. */
const REJECTION_NOTICE_WINDOW_MS = 10 * 60 * 1000;

const SETUP_HINT =
  "Flaio ignores Slack replies until at least one Slack member ID is allowed. " +
  "In Flaio press Ctrl+S and set *Slack: Allowed User IDs*, or run " +
  "`flaio settings set connectors.slack.allowedUserIds <your member ID>`. " +
  "Your member ID is under your Slack profile, More (⋮), Copy member ID.";

import { makeDebugLog } from "../debug.js";

const debugLog = makeDebugLog("slack");

export class SlackAdapter implements IConnector {
  readonly name = "slack";
  readonly displayName = "Slack";
  private _status: ConnectorStatus = "disconnected";
  private promptHandler: ((prompt: string, sessionId?: string) => void) | null = null;
  private webClient: any = null;
  private socketClient: any = null;

  // Per-session threading
  private sessionThreads: Map<string, string> = new Map(); // sessionId → thread root ts
  private threadToSession: Map<string, string> = new Map(); // thread root ts → sessionId
  private pendingThreads: Map<string, Promise<string | null>> = new Map(); // mutex for ensureSessionThread
  private botUserId: string | null = null;

  // Typing placeholders — maps sessionId → placeholder message ts
  private typingMessages: Map<string, string> = new Map();

  // Thread polling for inbound prompts (reliable fallback for Socket Mode)
  private threadLastSeen: Map<string, string> = new Map(); // threadRootTs → last processed msg ts
  private threadPollTimer: ReturnType<typeof setInterval> | null = null;

  // Rate limit backoff state
  private pollBackoffMs = 0;
  private consecutiveErrors = 0;
  private static readonly MAX_BACKOFF_MS = 60_000;

  // Sender authorisation: only allowlisted Slack users can drive a session.
  private readonly allowlist: SenderAllowlist;
  private readonly noticeLimiter: NoticeRateLimiter;

  constructor(
    private config: SlackConfig,
    options: { now?: () => number } = {},
  ) {
    this.allowlist = new SenderAllowlist(config.allowedUserIds ?? []);
    this.noticeLimiter = new NoticeRateLimiter(REJECTION_NOTICE_WINDOW_MS, options.now);
  }

  get status(): ConnectorStatus {
    return this._status;
  }

  async connect(): Promise<void> {
    this._status = "connecting";

    try {
      // @ts-ignore — optional dependency, installed when Slack connector is enabled
      const webApiModule: any = await import("@slack/web-api");
      this.webClient = new webApiModule.WebClient(this.config.botToken);

      // Resolve bot user ID for filtering own messages
      try {
        const authResult = await this.webClient.auth.test();
        this.botUserId = authResult.user_id ?? null;
      } catch {
        // Non-fatal — bot filtering will rely on bot_id/subtype only
        this.botUserId = null;
      }

      // Try Socket Mode if appToken is provided
      if (this.config.appToken) {
        try {
          // @ts-ignore — optional dependency
          const socketModule: any = await import("@slack/socket-mode");
          this.socketClient = new socketModule.SocketModeClient({
            appToken: this.config.appToken,
          });

          this.socketClient.on("message", (event: any) => {
            if (typeof event?.ack === "function") {
              Promise.resolve(event.ack()).catch(() => {});
            }
            this.handleSocketMessage(event);
          });

          await this.socketClient.start();
        } catch {
          // Socket Mode optional — fall back to polling
          this.socketClient = null;
        }
      }

      this._status = "connected";
      this.startThreadPolling();
      await this.postSetupHintIfUnconfigured();
    } catch (err) {
      this._status = "error";
      throw err;
    }
  }

  async disconnect(): Promise<void> {
    this.stopThreadPolling();

    if (this.socketClient) {
      try {
        await this.socketClient.disconnect();
      } catch {
        // Best effort
      }
    }
    this.webClient = null;
    this.socketClient = null;
    this.sessionThreads.clear();
    this.pendingThreads.clear();
    this.threadToSession.clear();
    this.threadLastSeen.clear();
    this.typingMessages.clear();
    this.noticeLimiter.clear();
    this.botUserId = null;
    this._status = "disconnected";
  }

  async requestPermission(request: PermissionRequest): Promise<PermissionReply> {
    if (!this.webClient) {
      return { allowed: false, message: "Slack not connected" };
    }

    const threadTs = await this.ensureSessionThread(request.sessionId, request.cwd);

    if (!threadTs) {
      debugLog(`permission request dropped for ${request.sessionId}: no thread`);
      return { allowed: false, message: "Could not create Slack thread" };
    }

    const inputStr = JSON.stringify(request.toolInput, null, 2);
    const truncated = inputStr.length > 2500 ? inputStr.slice(0, 2500) + "\n..." : inputStr;

    const fallbackText = `*Agent needs permission*\n*Tool:* \`${request.toolName}\`\n\`\`\`${truncated}\`\`\`\nReply: *allow* or *deny*`;

    const blocks: any[] = [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*Agent needs permission*\n*Tool:* \`${request.toolName}\``,
        },
      },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `\`\`\`${truncated}\`\`\``,
        },
      },
      {
        type: "section",
        text: { type: "mrkdwn", text: "Reply in this thread: *allow* or *deny*" },
      },
    ];

    try {
      const result = await this.webClient.chat.postMessage({
        channel: this.config.channelId,
        thread_ts: threadTs,
        text: fallbackText,
        blocks,
        unfurl_links: false,
      });

      const msgTs = result.ts as string;

      // Wait for text reply in thread
      const reply = await this.pollForReply(threadTs, msgTs);

      // Update the original message — replace buttons with result
      const resultEmoji = reply.allowed ? "\u2705" : "\u274c";
      const resultLabel = reply.allowed ? "Allowed" : "Denied";
      try {
        await this.webClient.chat.update({
          channel: this.config.channelId,
          ts: msgTs,
          text: `${resultEmoji} *${resultLabel}* — \`${request.toolName}\``,
          blocks: [
            {
              type: "section",
              text: {
                type: "mrkdwn",
                text: `${resultEmoji} *${resultLabel}* — \`${request.toolName}\`\n\`\`\`${truncated}\`\`\``,
              },
            },
          ],
          unfurl_links: false,
        });
      } catch {
        // Fallback: post a reply instead
        await this.webClient.chat.postMessage({
          channel: this.config.channelId,
          thread_ts: threadTs,
          text: `${resultEmoji} *${resultLabel}*`,
          unfurl_links: false,
        }).catch(() => {});
      }

      return reply;
    } catch (err) {
      debugLog(`permission request API error for ${request.sessionId}:`, String(err));
      return { allowed: false, message: "Slack API error" };
    }
  }

  async postToolResult(result: ToolResult): Promise<void> {
    if (!this.webClient) return;

    const threadTs = await this.ensureSessionThread(result.sessionId);
    if (!threadTs) return;

    const inputStr = JSON.stringify(result.input, null, 2);
    const truncInput = inputStr.length > 500 ? inputStr.slice(0, 500) + "..." : inputStr;
    const truncOutput = result.output.length > 2500 ? "..." + result.output.slice(-2500) : result.output;

    const text = [
      `*Tool completed:* \`${result.toolName}\``,
      "",
      `*Input:*`,
      "```",
      truncInput,
      "```",
      `*Result:*`,
      "```",
      truncOutput || "(empty)",
      "```",
    ].join("\n");

    try {
      await this.webClient.chat.postMessage({
        channel: this.config.channelId,
        thread_ts: threadTs,
        text,
        unfurl_links: false,
      });
    } catch {
      // Non-critical
    }
  }

  async postNotification(notification: SessionNotification): Promise<void> {
    if (!this.webClient) return;

    if (notification.type === "started") {
      // "started" is the thread root — ensureSessionThread creates the top-level message
      await this.ensureSessionThread(notification.sessionId, notification.cwd);
      return;
    }

    const threadTs = await this.ensureSessionThread(notification.sessionId, notification.cwd);

    // If thread creation failed, we can't post — drop the message with a log
    if (!threadTs) {
      debugLog(`dropping ${notification.type} for ${notification.sessionId}: no thread`);
      return;
    }

    // Typing placeholder — post "_Thinking..._" and store its ts for later editing
    if (notification.type === "typing") {
      try {
        const result = await this.webClient.chat.postMessage({
          channel: this.config.channelId,
          thread_ts: threadTs,
          text: "_Thinking..._",
          unfurl_links: false,
        });
        if (result.ts) {
          this.typingMessages.set(notification.sessionId, result.ts as string);
          debugLog(`posted typing placeholder for ${notification.sessionId}`);
        }
      } catch (err) {
        debugLog(`typing placeholder failed for ${notification.sessionId}:`, String(err));
      }
      return;
    }

    // Agent response — edit the typing placeholder in-place, or post a new message
    if (notification.type === "response") {
      const truncated =
        notification.message.length > 3000
          ? notification.message.slice(0, 3000) + "\n..."
          : notification.message;

      const placeholderTs = this.typingMessages.get(notification.sessionId);
      if (placeholderTs) {
        this.typingMessages.delete(notification.sessionId);
        try {
          await this.webClient.chat.update({
            channel: this.config.channelId,
            ts: placeholderTs,
            text: truncated,
            unfurl_links: false,
          });
          debugLog(`edited typing placeholder with response for ${notification.sessionId} (${truncated.length} chars)`);
          return;
        } catch (err) {
          debugLog(`chat.update failed for ${notification.sessionId}, falling back to new message:`, String(err));
          // Fall through to post a new message
        }
      }

      try {
        await this.webClient.chat.postMessage({
          channel: this.config.channelId,
          thread_ts: threadTs,
          text: truncated,
          unfurl_links: false,
        });
        debugLog(`posted response to ${notification.sessionId} (${truncated.length} chars)`);
      } catch (err) {
        debugLog(`response post failed for ${notification.sessionId}:`, String(err));
      }
      return;
    }

    // On stopped — delete any leftover typing placeholder (agent exited without response)
    if (notification.type === "stopped") {
      const placeholderTs = this.typingMessages.get(notification.sessionId);
      if (placeholderTs) {
        this.typingMessages.delete(notification.sessionId);
        try {
          await this.webClient.chat.delete({
            channel: this.config.channelId,
            ts: placeholderTs,
          });
          debugLog(`deleted orphaned typing placeholder for ${notification.sessionId}`);
        } catch (err) {
          debugLog(`failed to delete typing placeholder for ${notification.sessionId}:`, String(err));
        }
      }
    }

    const typeLabels: Record<string, string> = {
      stopped: "Session ended",
      waiting_input: "Waiting for input",
      error: "Error",
    };

    const text = [
      `*${typeLabels[notification.type] ?? notification.type}*`,
      notification.message,
    ]
      .filter(Boolean)
      .join("\n");

    try {
      await this.webClient.chat.postMessage({
        channel: this.config.channelId,
        thread_ts: threadTs,
        text,
        unfurl_links: false,
      });
    } catch (err) {
      debugLog(`${notification.type} post failed for ${notification.sessionId}:`, String(err));
    }

    // Clean up maps when session ends
    if (notification.type === "stopped") {
      this.sessionThreads.delete(notification.sessionId);
      this.threadToSession.delete(threadTs);
      this.threadLastSeen.delete(threadTs);
    }
  }

  onPrompt(handler: (prompt: string, sessionId?: string) => void): () => void {
    this.promptHandler = handler;
    return () => { this.promptHandler = null; };
  }

  cleanupSession(sessionId: string): void {
    const threadTs = this.sessionThreads.get(sessionId);
    if (threadTs) {
      this.threadToSession.delete(threadTs);
      this.threadLastSeen.delete(threadTs);
    }
    this.sessionThreads.delete(sessionId);
    this.pendingThreads.delete(sessionId);
    this.typingMessages.delete(sessionId);
  }

  // ---------------------------------------------------------------------------
  // Thread management
  // ---------------------------------------------------------------------------

  private async ensureSessionThread(sessionId: string, cwd?: string): Promise<string | null> {
    const existing = this.sessionThreads.get(sessionId);
    if (existing) return existing;

    // Mutex: if another call is already creating this thread, wait for it
    const pending = this.pendingThreads.get(sessionId);
    if (pending) return pending;

    const promise = this._createSessionThread(sessionId, cwd);
    this.pendingThreads.set(sessionId, promise);
    try {
      return await promise;
    } finally {
      this.pendingThreads.delete(sessionId);
    }
  }

  private async _createSessionThread(sessionId: string, cwd?: string): Promise<string | null> {
    const project = cwd?.split("/").filter(Boolean).pop() ?? "unknown";

    const text = [
      `*Session started*`,
      `*Project:* \`${project}\``,
      cwd ? `*CWD:* \`${cwd}\`` : null,
      `*Session:* \`${sessionId}\``,
    ]
      .filter(Boolean)
      .join("\n");

    // Retry once on failure (transient network errors)
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const result = await this.webClient.chat.postMessage({
          channel: this.config.channelId,
          text,
          unfurl_links: false,
        });

        const ts = result.ts as string;
        if (ts) {
          this.sessionThreads.set(sessionId, ts);
          this.threadToSession.set(ts, sessionId);
          this.threadLastSeen.set(ts, ts);
          return ts;
        }
      } catch (err) {
        debugLog(`ensureSessionThread attempt ${attempt + 1} failed for ${sessionId}:`, String(err));
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    }

    debugLog(`ensureSessionThread gave up for ${sessionId}`);
    return null;
  }

  // ---------------------------------------------------------------------------
  // Sender authorisation
  // ---------------------------------------------------------------------------

  /** Classify who sent a Slack message: a bot, or a human against the allowlist. */
  classifySender(msg: { user?: string; bot_id?: string; subtype?: string }): SenderDecision {
    if (msg.bot_id || msg.subtype === "bot_message") return "bot";
    if (this.botUserId && msg.user === this.botUserId) return "bot";
    return this.allowlist.decide(msg.user);
  }

  /**
   * True only for an allowlisted human. Every other message is dropped here,
   * before it can reach permission approval or prompt injection; a rejected
   * human gets at most one ephemeral notice per window.
   */
  private isAuthorisedSender(msg: {
    user?: string;
    bot_id?: string;
    subtype?: string;
    thread_ts?: string;
  }): boolean {
    const decision = this.classifySender(msg);
    if (decision === "allowed") return true;
    if (decision === "bot") return false;

    debugLog(
      decision === "unconfigured"
        ? `ignored message from ${msg.user ?? "unknown user"}: no allowed Slack user IDs configured`
        : `ignored message from ${msg.user ?? "unknown user"}: not in allowed Slack user IDs`,
    );
    void this.noticeRejectedSender(msg.user, decision, msg.thread_ts);
    return false;
  }

  private async noticeRejectedSender(
    userId: string | undefined,
    decision: "not_allowed" | "unconfigured",
    threadTs: string | undefined,
  ): Promise<void> {
    if (!this.webClient || !userId) return;
    if (!this.noticeLimiter.tryAcquire(userId)) return;

    const text =
      decision === "unconfigured"
        ? `Flaio ignored your message. ${SETUP_HINT} Your member ID is \`${userId}\`.`
        : "Flaio ignored your message: only allowed Slack users can send prompts or answer " +
          `permission requests. To allow you, the owner adds \`${userId}\` to *Slack: Allowed User IDs* in Flaio.`;

    try {
      await this.webClient.chat.postEphemeral({
        channel: this.config.channelId,
        user: userId,
        text,
        ...(threadTs ? { thread_ts: threadTs } : {}),
      });
    } catch (err) {
      debugLog(`rejection notice to ${userId} failed:`, String(err));
    }
  }

  private async postSetupHintIfUnconfigured(): Promise<void> {
    if (this.allowlist.isConfigured || !this.webClient) return;
    debugLog("no allowed Slack user IDs configured: all Slack replies will be ignored");
    try {
      await this.webClient.chat.postMessage({
        channel: this.config.channelId,
        text: `*Flaio connected, replies disabled.* ${SETUP_HINT}`,
        unfurl_links: false,
      });
    } catch (err) {
      debugLog("setup hint post failed:", String(err));
    }
  }

  // ---------------------------------------------------------------------------
  // Socket Mode — messages
  // ---------------------------------------------------------------------------

  private handleSocketMessage(event: any): void {
    if (!this.promptHandler) return;

    const msg = event?.event ?? event;
    const text = (msg?.text ?? "").trim();
    if (!text) return;

    // Filter: wrong channel
    if (msg.channel && msg.channel !== this.config.channelId) return;

    // Filter: bots, and humans who are not allowed to drive a session
    if (!this.isAuthorisedSender(msg)) return;

    // Filter: allow/deny keywords — those are handled by permission polling, not prompts
    const lower = text.toLowerCase();
    if (ALLOW_WORDS.includes(lower) || DENY_WORDS.includes(lower)) return;

    // Track this message so the thread poll doesn't re-deliver it
    const threadRootTs = msg.thread_ts;
    if (threadRootTs && msg.ts) {
      const prev = this.threadLastSeen.get(threadRootTs);
      if (!prev || msg.ts > prev) {
        this.threadLastSeen.set(threadRootTs, msg.ts);
      }
    }

    // Thread routing: look up which session this thread belongs to
    if (threadRootTs) {
      const sessionId = this.threadToSession.get(threadRootTs);
      this.promptHandler(text, sessionId);
    } else {
      // Top-level message — routes to active session (no sessionId)
      this.promptHandler(text);
    }
  }

  // ---------------------------------------------------------------------------
  // Thread polling — reliable path for inbound prompts via API
  // ---------------------------------------------------------------------------

  private startThreadPolling(): void {
    if (this.threadPollTimer) {
      clearInterval(this.threadPollTimer);
    }
    const interval = this.config.pollInterval ?? 3000;
    this.threadPollTimer = setInterval(() => {
      this.pollSessionThreads().catch(() => {});
    }, interval);
  }

  private stopThreadPolling(): void {
    if (this.threadPollTimer) {
      clearInterval(this.threadPollTimer);
      this.threadPollTimer = null;
    }
  }

  private async pollSessionThreads(): Promise<void> {
    if (!this.webClient || !this.promptHandler) return;

    // If backing off, skip this poll cycle
    if (this.pollBackoffMs > 0) {
      this.pollBackoffMs = Math.max(0, this.pollBackoffMs - (this.config.pollInterval ?? 3000));
      return;
    }

    for (const [sessionId, threadTs] of this.sessionThreads) {
      if (!threadTs) continue;
      const lastSeen = this.threadLastSeen.get(threadTs) ?? threadTs;

      try {
        const result = await this.webClient.conversations.replies({
          channel: this.config.channelId,
          ts: threadTs,
          oldest: lastSeen,
          limit: 20,
        });

        this.consecutiveErrors = 0;

        if (!result.messages) continue;

        let maxTs = lastSeen;
        for (const msg of result.messages) {
          // Re-read from map each iteration — Socket Mode may have updated it
          // between our API call and now, preventing duplicate delivery
          const currentLastSeen = this.threadLastSeen.get(threadTs) ?? threadTs;
          if (msg.ts <= currentLastSeen) continue;
          if (msg.ts > maxTs) maxTs = msg.ts;

          const text = (msg.text ?? "").trim();
          if (!text) continue;

          if (!this.isAuthorisedSender(msg)) continue;

          const lower = text.toLowerCase();
          if (ALLOW_WORDS.includes(lower) || DENY_WORDS.includes(lower)) continue;

          this.promptHandler(text, sessionId);
        }

        if (maxTs > lastSeen) {
          this.threadLastSeen.set(threadTs, maxTs);
        }
      } catch (err: any) {
        this.consecutiveErrors++;

        const retryAfter = err?.data?.response_metadata?.retry_after
          ?? err?.retryAfter
          ?? (err?.status === 429 ? 30 : 0);

        if (retryAfter > 0) {
          this.pollBackoffMs = retryAfter * 1000;
          debugLog(`Rate limited by Slack, backing off ${retryAfter}s`);
          return;
        }

        if (this.consecutiveErrors >= 3) {
          this.pollBackoffMs = Math.min(
            1000 * Math.pow(2, this.consecutiveErrors - 3),
            SlackAdapter.MAX_BACKOFF_MS,
          );
          debugLog(`${this.consecutiveErrors} consecutive poll errors, backing off ${this.pollBackoffMs}ms`);
          return;
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Permission reply polling (text-based fallback)
  // ---------------------------------------------------------------------------

  private async pollForReply(
    threadRootTs: string,
    afterTs: string,
  ): Promise<PermissionReply> {
    const timeout = this.config.timeout ?? 300000;
    const interval = this.config.pollInterval ?? 2000;
    const deadline = Date.now() + timeout;
    let currentInterval = interval;

    while (Date.now() < deadline) {
      try {
        const result = await this.webClient.conversations.replies({
          channel: this.config.channelId,
          ts: threadRootTs,
          oldest: afterTs,
          limit: 50,
        });

        currentInterval = interval;

        if (result.messages) {
          for (const msg of result.messages) {
            if (msg.ts <= afterTs) continue;

            const msgText = (msg.text ?? "").trim().toLowerCase();
            if (!msgText) continue;
            if (!this.isAuthorisedSender(msg)) continue;

            if (ALLOW_WORDS.includes(msgText)) return { allowed: true };
            if (DENY_WORDS.includes(msgText)) return { allowed: false, message: "Denied by user" };
          }
        }
      } catch (err: any) {
        const retryAfter = err?.data?.response_metadata?.retry_after
          ?? err?.retryAfter
          ?? (err?.status === 429 ? 30 : 0);

        if (retryAfter > 0) {
          currentInterval = retryAfter * 1000;
        } else {
          currentInterval = Math.min(currentInterval * 2, 30_000);
        }
      }

      await new Promise((r) => setTimeout(r, currentInterval));
    }

    return { allowed: false, message: "Timed out" };
  }
}
