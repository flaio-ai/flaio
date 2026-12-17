// ---------------------------------------------------------------------------
// Orchestrator activity log.
//
// Every tool call the orchestrator makes (refusals included), every wake and
// every lifecycle change is recorded twice: in a bounded in-memory ring (for
// the TUI feed and tests) and as one JSON line in
// ~/.config/flaio/orchestrator/activity.jsonl, so the user can audit what the
// orchestrator did after the fact.
// ---------------------------------------------------------------------------

import fs from "node:fs";
import path from "node:path";
import { getConfigDir } from "../config/config.js";

export type ActivityOutcome = "ok" | "refused" | "error" | "info";

export interface ActivityEntry {
  /** epoch ms */
  at: number;
  /** "tool" = a tool call, "wake" = an event batch delivered, "lifecycle" = start/stop/restart, "inbox" = queue notes. */
  type: "tool" | "wake" | "lifecycle" | "inbox";
  /** Tool name, or a short action name. */
  action: string;
  outcome: ActivityOutcome;
  /** Short human-readable detail (refusal reason, target session, …). */
  detail?: string;
  /** Tool input, size-capped. */
  input?: unknown;
}

export const ACTIVITY_RING_SIZE = 200;
/** The JSONL file is rotated to activity.jsonl.1 once it passes this size. */
export const ACTIVITY_FILE_MAX_BYTES = 5 * 1024 * 1024;
const INPUT_STRING_MAX = 500;

/** ~/.config/flaio/orchestrator — the log, the wake counter and the orchestrator's workspace live here. */
export function orchestratorDir(): string {
  return path.join(getConfigDir(), "orchestrator");
}

export function defaultActivityLogPath(): string {
  return path.join(orchestratorDir(), "activity.jsonl");
}

/** Copy of a tool input that is safe to log: long strings are cut. */
export function capForLog(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return value.length <= INPUT_STRING_MAX ? value : `${value.slice(0, INPUT_STRING_MAX)}… (${value.length} chars)`;
  }
  if (value === null || typeof value !== "object") return value;
  if (depth >= 3) return "[…]";
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => capForLog(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = capForLog(v, depth + 1);
  return out;
}

export interface ActivityLogOptions {
  /** JSONL file; null = memory only. Default: ~/.config/flaio/orchestrator/activity.jsonl. */
  filePath?: string | null;
  ringSize?: number;
  now?: () => number;
}

export class ActivityLog {
  private ring: ActivityEntry[] = [];
  private listeners = new Set<(entry: ActivityEntry) => void>();
  private readonly filePath: string | null;
  private readonly ringSize: number;
  private readonly now: () => number;
  private dirReady = false;

  constructor(options: ActivityLogOptions = {}) {
    this.filePath = options.filePath === undefined ? defaultActivityLogPath() : options.filePath;
    this.ringSize = options.ringSize ?? ACTIVITY_RING_SIZE;
    this.now = options.now ?? Date.now;
  }

  record(entry: Omit<ActivityEntry, "at"> & { at?: number }): ActivityEntry {
    const full: ActivityEntry = { ...entry, at: entry.at ?? this.now() };
    if (full.input !== undefined) full.input = capForLog(full.input);
    this.ring.push(full);
    if (this.ring.length > this.ringSize) this.ring.splice(0, this.ring.length - this.ringSize);
    this.append(full);
    for (const listener of this.listeners) {
      try {
        listener(full);
      } catch {
        // a broken listener never breaks logging
      }
    }
    return full;
  }

  /** Entries in memory, oldest first. */
  entries(): ActivityEntry[] {
    return [...this.ring];
  }

  onEntry(listener: (entry: ActivityEntry) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private append(entry: ActivityEntry): void {
    if (!this.filePath) return;
    try {
      if (!this.dirReady) {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
        this.dirReady = true;
      }
      try {
        if (fs.statSync(this.filePath).size > ACTIVITY_FILE_MAX_BYTES) {
          fs.renameSync(this.filePath, `${this.filePath}.1`);
        }
      } catch {
        // no file yet
      }
      fs.appendFileSync(this.filePath, JSON.stringify(entry) + "\n", { encoding: "utf-8", mode: 0o600 });
    } catch {
      // The log is best effort: a full disk must not break a tool call.
    }
  }
}

const SHORT_ACTIONS: Record<string, string> = {
  list_sessions: "list",
  read_session: "read",
  start_session: "start",
  send_to_session: "send",
  stop_session: "stop",
  notify_user: "notify",
};

/**
 * One compact feed line for an entry (the sidebar is narrow; the file has the
 * full record): `start #4 claude in /work/app`, `stop ✗ you cannot stop…`,
 * `wake 2 event(s): …`. Session ids are shortened to `#N`.
 */
export function describeEntry(entry: ActivityEntry): string {
  const action = SHORT_ACTIONS[entry.action] ?? entry.action;
  const mark = entry.outcome === "refused" ? " ✗" : entry.outcome === "error" ? " !" : "";
  const detail = entry.detail ? ` ${entry.detail.replace(/\bsession-(\d+)(?:-[a-z0-9]+)?\b/g, "#$1")}` : "";
  return `${action}${mark}${detail}`;
}
