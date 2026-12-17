// ---------------------------------------------------------------------------
// AttentionTracker: the open attention set of one session.
//
// Fed by AgentSession: Claude Code hook events (onHook) and, for drivers whose
// hooks do not describe prompts, status changes with the screen (onStatus).
// Emits "change" with the new set whenever it changes; the relay client sends
// it as cli_session_attention. answer() types a web answer into the session.
//
// Each "change" also says why items left the set (AttentionResolution):
// answered_remote (answer() applied it), answered_local (the agent moved on:
// the person answered in the terminal first), superseded (a new prompt
// replaced it) or session_ended.
// ---------------------------------------------------------------------------

import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  LIVE_SESSION_LIMITS,
  sanitizeAttentionAnswer,
  type AttentionResolution,
  type AttentionResolutionReason,
  type SessionAttention,
} from "../../contracts/live-sessions.js";
import { typeIntoSession } from "../../orchestrator/type-text.js";
import type { AgentStatus } from "../drivers/base-driver.js";
import type { DetailedStatus, HookEvent } from "../sideband/status-resolver.js";
import { planAnswer, type AnswerError, type AnswerStep } from "./answer.js";
import {
  extractFromClaudeHook,
  extractFromScreen,
  type AttentionSignal,
  type ExtractContext,
  type OpenAttention,
} from "./extract.js";

/** The part of an AgentSession an answer is typed into. */
export interface AnswerTarget {
  readonly status: AgentStatus;
  readonly detailedStatus: DetailedStatus;
  write(data: string): void;
}

export type AnswerResult =
  | { ok: true }
  | {
      ok: false;
      /**
       * unknown_request: no open item has that id (answered already, or gone).
       * invalid_answer: the answer does not parse.
       * stale: the session is no longer showing the prompt.
       */
      error: AnswerError | "unknown_request" | "invalid_answer" | "stale" | "write_failed";
    };

export interface AttentionTrackerOptions {
  driverName: string;
  now?: () => number;
  newId?: () => string;
  /** Delay before Enter after typed text (tests). */
  submitDelayMs?: number;
  /** Replaces setTimeout-based waits between answer steps (tests). */
  sleep?: (ms: number) => Promise<void>;
}

/** The screen's lines, or none when reading it fails. */
export function readScreen(screen: () => string[]): string[] {
  try {
    return screen();
  } catch {
    return [];
  }
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class AttentionTracker extends EventEmitter {
  private open: OpenAttention[] = [];
  private readonly driverName: string;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly submitDelayMs: number | undefined;
  private readonly sleep: (ms: number) => Promise<void>;
  /** Request id being answered: further answers to it are refused until it settles. */
  private answering: string | null = null;

  constructor(options: AttentionTrackerOptions) {
    super();
    this.driverName = options.driverName;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
    this.submitDelayMs = options.submitDelayMs;
    this.sleep = options.sleep ?? defaultSleep;
  }

  /** The open set, oldest first (what cli_session_attention carries). */
  list(): SessionAttention[] {
    return this.open.map((o) => ({ ...o.attention, ...(o.attention.options ? { options: [...o.attention.options] } : {}) }));
  }

  /** A Claude Code hook event (sideband). */
  onHook(event: HookEvent): void {
    this.apply(extractFromClaudeHook(event, this.context()));
  }

  /** A status change of a session whose hooks do not describe prompts; `screen` reads its text. */
  onStatus(status: AgentStatus, screen: () => string[]): void {
    const needsScreen = status === "waiting_permission" || status === "waiting_input";
    const lines = needsScreen ? readScreen(screen) : [];
    this.apply(extractFromScreen(status, lines, this.context()));
  }

  /** Drop everything (the session exited or was killed). */
  clear(): void {
    this.apply({ op: "clear" }, "session_ended");
  }

  /**
   * Answer an open item from the web: checks the request is open and the
   * answer fits it, types the answer into `target`, then removes the item.
   */
  async answer(requestId: string, rawAnswer: unknown, target: AnswerTarget): Promise<AnswerResult> {
    const item = this.open.find((o) => o.attention.requestId === requestId);
    if (!item || this.answering === requestId) return { ok: false, error: "unknown_request" };
    const answer = sanitizeAttentionAnswer(rawAnswer, item.attention.options ?? []);
    if (!answer) return { ok: false, error: "invalid_answer" };
    if (!this.stillShowing(item, target)) return { ok: false, error: "stale" };
    const plan = planAnswer(item, answer, this.driverName);
    if (!plan.ok) return { ok: false, error: plan.error };

    this.answering = requestId;
    try {
      await plan.steps.reduce<Promise<void>>(
        (previous, step) => previous.then(() => this.runStep(step, target)),
        Promise.resolve(),
      );
    } catch {
      return { ok: false, error: "write_failed" };
    } finally {
      this.answering = null;
    }
    this.remove(requestId, "answered_remote");
    return { ok: true };
  }

  // ---- internals ----------------------------------------------------------------

  private context(): ExtractContext {
    return { now: this.now(), newId: this.newId };
  }

  /** Whether the session still shows the prompt the item was opened for. */
  private stillShowing(item: OpenAttention, target: AnswerTarget): boolean {
    if (target.status === "exited") return false;
    if (item.channel === "prompt") {
      return target.status === "waiting_input" && target.detailedStatus.state !== "waiting_permission";
    }
    return true;
  }

  private async runStep(step: AnswerStep, target: AnswerTarget): Promise<void> {
    switch (step.kind) {
      case "keys":
        target.write(step.data);
        return;
      case "wait":
        await this.sleep(step.ms);
        return;
      case "type":
        await typeIntoSession(target, step.text, { submit: true, delayMs: this.submitDelayMs });
        return;
    }
  }

  /**
   * `clearReason`: why a clear removes items. Hook and screen clears mean the
   * agent moved on while the item was open, i.e. it was answered locally.
   */
  private apply(signal: AttentionSignal, clearReason: AttentionResolutionReason = "answered_local"): void {
    const before = this.open;
    switch (signal.op) {
      case "none":
        return;
      case "clear":
        if (before.length === 0) return;
        this.open = [];
        this.emitChange(this.resolutions(before, clearReason));
        return;
      case "open_if_none":
        if (before.some((o) => o.attention.kind === signal.item.attention.kind)) return;
        break;
      case "open":
        break;
    }
    // A terminal shows one prompt at a time: a new one replaces what was open.
    this.open = [signal.item].slice(0, LIVE_SESSION_LIMITS.attentionPerSession);
    this.emitChange(this.resolutions(before, "superseded"));
  }

  private remove(requestId: string, reason: AttentionResolutionReason): void {
    const gone = this.open.filter((o) => o.attention.requestId === requestId);
    if (gone.length === 0) return;
    this.open = this.open.filter((o) => o.attention.requestId !== requestId);
    this.emitChange(this.resolutions(gone, reason));
  }

  private resolutions(items: readonly OpenAttention[], reason: AttentionResolutionReason): AttentionResolution[] {
    const at = this.now();
    return items.map((o) => ({ requestId: o.attention.requestId, reason, at }));
  }

  /** "change" carries the new open set and the items that left it. */
  private emitChange(resolved: AttentionResolution[]): void {
    this.emit("change", this.list(), resolved);
  }
}
