// ---------------------------------------------------------------------------
// Builds the HandoffNote of a source session.
//
// Primary path: type a fixed request into the session (only while it waits
// for input) and parse the agent's delimited answer from the PTY output.
// Fallback: assemble a note from what Flaio can see without the agent: the
// screen, git state and the ticket workspace files. Evidence (git output,
// screen text, workspace files) travels next to the note; the contract's
// HandoffNote has no field for it.
// ---------------------------------------------------------------------------

import path from "node:path";
import type { AgentStatus } from "../agents/drivers/base-driver.js";
import type { HandoffNote, HandoffSource } from "../contracts/handoff.js";
import { runSafeGit } from "../relay/safe-git.js";
import { stripAnsi } from "../strip-ansi.js";
import { XtermBridge } from "../terminal/xterm-bridge.js";
import { readWorkspace } from "../workspace/ticket-workspace.js";
import {
  buildNoteRequest,
  handoffMarkers,
  newHandoffNonce,
  parseHandoffNote,
  HANDOFF_NOTE_LIMITS,
  type HandoffNoteOrigin,
} from "./note-format.js";

/** The part of AgentSession the note builder needs (fakes implement it in tests). */
export interface HandoffSourceSession {
  readonly id: string;
  readonly driverName: string;
  readonly cwd: string;
  readonly status: AgentStatus;
  readonly cols: number;
  readonly rows: number;
  write(data: string): void;
  onRawData(listener: (data: string) => void): () => void;
  getPlainText(maxLines?: number): string[];
}

/** A private terminal that replays the session's raw output, so reading it never depends on the session's own (disposable) screen. */
export interface NoteScreen {
  write(data: string): void;
  lines(): string[];
  dispose(): void;
}

export const NOTE_REQUEST_DEFAULTS = {
  /** How long the agent gets to write the note. */
  timeoutMs: 90_000,
  pollMs: 400,
  /** Wait after the end marker shows up, so the last redraw lands. */
  settleMs: 300,
  /** Delay between typing the request and pressing Enter (same as the connector prompt bridge). */
  submitDelayMs: 100,
  /** Raw output kept for parsing (the tail). */
  maxRawChars: 512 * 1024,
} as const;

export type NoteRequestFailure = "not_idle" | "timeout" | "aborted" | "session_ended" | "waiting_permission";

export type NoteRequestResult = { ok: true; note: HandoffNote } | { ok: false; reason: NoteRequestFailure };

export interface NoteRequestOptions {
  source: HandoffSource;
  /** Current status of the session; defaults to the session's own. */
  getStatus?: () => AgentStatus | null;
  nonce?: string;
  timeoutMs?: number;
  pollMs?: number;
  settleMs?: number;
  submitDelayMs?: number;
  signal?: AbortSignal;
  createScreen?: (cols: number, rows: number) => NoteScreen;
}

function defaultScreen(cols: number, rows: number): NoteScreen {
  const bridge = new XtermBridge(cols, rows, 5_000);
  return {
    write: (data) => {
      bridge.writeSync(data);
    },
    lines: () => bridge.extractPlainText(),
    dispose: () => bridge.dispose(),
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Ask the source agent for a handoff note. Types nothing unless the session is
 * waiting for input: a running agent would take the text as a follow-up, and a
 * permission prompt would take the keystrokes as an answer.
 */
export async function requestNoteFromAgent(
  session: HandoffSourceSession,
  options: NoteRequestOptions,
): Promise<NoteRequestResult> {
  const getStatus = options.getStatus ?? (() => session.status);
  if (getStatus() !== "waiting_input" || session.status === "waiting_permission") return { ok: false, reason: "not_idle" };
  if (options.signal?.aborted) return { ok: false, reason: "aborted" };

  const timeoutMs = options.timeoutMs ?? NOTE_REQUEST_DEFAULTS.timeoutMs;
  const pollMs = options.pollMs ?? NOTE_REQUEST_DEFAULTS.pollMs;
  const settleMs = options.settleMs ?? NOTE_REQUEST_DEFAULTS.settleMs;
  const submitDelayMs = options.submitDelayMs ?? NOTE_REQUEST_DEFAULTS.submitDelayMs;
  const nonce = options.nonce ?? newHandoffNonce();
  const { end } = handoffMarkers(nonce);

  let raw = "";
  let screen: NoteScreen | null = null;
  try {
    screen = (options.createScreen ?? defaultScreen)(session.cols, session.rows);
  } catch {
    // No private terminal: the stripped raw output is still parsed.
  }
  const unsubscribe = session.onRawData((data) => {
    raw += data;
    if (raw.length > NOTE_REQUEST_DEFAULTS.maxRawChars) raw = raw.slice(-NOTE_REQUEST_DEFAULTS.maxRawChars / 2);
    try {
      screen?.write(data);
    } catch {
      // Keep accumulating raw output.
    }
  });

  const screenText = (): string => {
    try {
      return screen ? screen.lines().join("\n") : "";
    } catch {
      return "";
    }
  };
  // In order: the raw output replayed through a private terminal (what the
  // agent actually drew), the raw output with escapes stripped (plain
  // streaming agents), then the session's own screen if it still exists.
  const tryParse = (): HandoffNote | null => {
    const candidates: (() => string)[] = [
      screenText,
      () => stripAnsi(raw),
      () => {
        try {
          return session.getPlainText(500).join("\n");
        } catch {
          return "";
        }
      },
    ];
    for (const candidate of candidates) {
      const text = candidate();
      if (!text.includes(end)) continue;
      const parsed = parseHandoffNote(text, nonce, options.source);
      if (parsed.ok) return parsed.note;
    }
    return null;
  };

  try {
    session.write(buildNoteRequest(nonce));
    await sleep(submitDelayMs);
    session.write("\r");

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (options.signal?.aborted) return { ok: false, reason: "aborted" };
      if (raw.includes(end) || screenText().includes(end)) {
        await sleep(settleMs);
        const note = tryParse();
        if (note) return { ok: true, note };
      }
      const status = getStatus();
      if (status === null || status === "exited") {
        const note = tryParse();
        return note ? { ok: true, note } : { ok: false, reason: "session_ended" };
      }
      if (status === "waiting_permission") return { ok: false, reason: "waiting_permission" };
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
    const note = tryParse();
    return note ? { ok: true, note } : { ok: false, reason: "timeout" };
  } finally {
    unsubscribe();
    try {
      screen?.dispose();
    } catch {
      // Already disposed.
    }
  }
}

// ---- evidence ----------------------------------------------------------------

export const EVIDENCE_LIMITS = {
  screenLines: 60,
  screenLineChars: 200,
  statusEntries: 100,
  gitChars: 4_000,
  commits: 10,
  fileChars: 4_000,
} as const;

/** What Flaio can see of the source session's work without asking the agent. Untrusted text throughout. */
export interface HandoffEvidence {
  isGitRepo: boolean;
  branch: string | null;
  /** `git status --porcelain` entries ("XY path"). */
  statusEntries: string[];
  /** Paths with uncommitted changes (tracked or untracked), relative to the working directory's repository root. */
  changedPaths: string[];
  /** True when the working tree has uncommitted changes. */
  dirty: boolean;
  diffStat: string | null;
  recentCommits: string[];
  /** .flaio/ticket/plan.md (head) and progress.md (tail), when present. */
  plan: string | null;
  progress: string | null;
  /** Last lines of the session's screen as plain text; only collected for a machine-assembled note. */
  screenTail: string[];
}

const GIT_TIMEOUT_MS = 10_000;

function capText(text: string, max: number, keep: "head" | "tail"): string {
  if (text.length <= max) return text;
  return keep === "head" ? `${text.slice(0, max)}\n[truncated]` : `[truncated]\n${text.slice(-max)}`;
}

/** Git state of `cwd` through the hardened git helper. Never throws: outside a repository everything is empty. */
export async function collectGitEvidence(
  cwd: string,
): Promise<Pick<HandoffEvidence, "isGitRepo" | "branch" | "statusEntries" | "changedPaths" | "dirty" | "diffStat" | "recentCommits">> {
  const empty = { isGitRepo: false, branch: null, statusEntries: [], changedPaths: [], dirty: false, diffStat: null, recentCommits: [] };
  let statusOut: string;
  try {
    statusOut = (await runSafeGit(cwd, ["status", "--porcelain=v1", "--branch", "-z"], { timeoutMs: GIT_TIMEOUT_MS })).stdout;
  } catch {
    return empty;
  }

  let branch: string | null = null;
  const statusEntries: string[] = [];
  const changedPaths: string[] = [];
  const fields = statusOut.split("\0");
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (!entry) continue;
    if (entry.startsWith("## ")) {
      const head = entry.slice(3).replace(/^No commits yet on /, "").split("...")[0].trim();
      branch = head && !head.startsWith("HEAD (no branch)") ? head : null;
      continue;
    }
    const code = entry.slice(0, 2);
    const file = entry.slice(3);
    // Renames and copies are followed by the original path as its own field.
    if (code.includes("R") || code.includes("C")) i++;
    if (!file) continue;
    changedPaths.push(file);
    statusEntries.push(`${code} ${file}`);
  }

  const run = async (args: string[]): Promise<string | null> => {
    try {
      return (await runSafeGit(cwd, args, { timeoutMs: GIT_TIMEOUT_MS })).stdout.trimEnd();
    } catch {
      return null;
    }
  };
  // No HEAD yet (fresh repository): fall back to the index diff.
  const diffStat = (await run(["diff", "--stat", "HEAD"])) ?? (await run(["diff", "--stat"]));
  const log = await run(["log", "--oneline", "--no-decorate", "-n", String(EVIDENCE_LIMITS.commits)]);

  return {
    isGitRepo: true,
    branch,
    statusEntries: statusEntries.slice(0, EVIDENCE_LIMITS.statusEntries),
    changedPaths: changedPaths.slice(0, HANDOFF_NOTE_LIMITS.files),
    dirty: changedPaths.length > 0,
    diffStat: diffStat ? capText(diffStat, EVIDENCE_LIMITS.gitChars, "tail") : null,
    recentCommits: log ? log.split("\n").filter(Boolean) : [],
  };
}

/** Git state plus the ticket workspace's plan and progress files (read through the workspace API, which refuses symlinks). */
export async function collectEvidence(cwd: string): Promise<HandoffEvidence> {
  const [git, workspace] = await Promise.all([
    collectGitEvidence(cwd),
    readWorkspace(cwd).catch(() => null),
  ]);
  return {
    ...git,
    plan: workspace?.plan?.trim() ? capText(workspace.plan.trim(), EVIDENCE_LIMITS.fileChars, "head") : null,
    progress: workspace?.progress?.trim() ? capText(workspace.progress.trim(), EVIDENCE_LIMITS.fileChars, "tail") : null,
    screenTail: [],
  };
}

/** Last lines of the session's screen, blank edges trimmed and long lines cut. Empty when the screen is gone. */
export function readScreenTail(session: Pick<HandoffSourceSession, "getPlainText">): string[] {
  let lines: string[];
  try {
    lines = session.getPlainText(EVIDENCE_LIMITS.screenLines * 3);
  } catch {
    return [];
  }
  const trimmed = lines.map((l) => stripAnsi(l).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trimEnd());
  while (trimmed.length > 0 && !trimmed[trimmed.length - 1]) trimmed.pop();
  while (trimmed.length > 0 && !trimmed[0]) trimmed.shift();
  return trimmed
    .slice(-EVIDENCE_LIMITS.screenLines)
    .map((l) => (l.length > EVIDENCE_LIMITS.screenLineChars ? `${l.slice(0, EVIDENCE_LIMITS.screenLineChars)}…` : l));
}

// ---- fallback ----------------------------------------------------------------

/**
 * A note assembled without the agent. It says so in its summary (the contract
 * has no origin field), claims nothing about what is done or left, and points
 * the next agent at the evidence.
 */
export function buildFallbackNote(source: HandoffSource, cwd: string, evidence: HandoffEvidence): HandoffNote {
  const where = path.basename(cwd) || cwd;
  const parts = [
    `Machine-assembled by Flaio: the ${source.driver} agent did not write this note.`,
    `It was working in "${where}"${evidence.branch ? ` on branch ${evidence.branch}` : ""}.`,
  ];
  if (!evidence.isGitRepo) parts.push("The directory is not a git repository.");
  else if (evidence.dirty) parts.push(`${evidence.changedPaths.length} path(s) have uncommitted changes.`);
  else parts.push("The working tree has no uncommitted changes.");
  parts.push("Work out the task and its state from the terminal excerpt, the git state and the ticket workspace files before continuing.");
  return {
    summary: parts.join(" "),
    done: [],
    remaining: [],
    filesTouched: evidence.changedPaths.slice(0, HANDOFF_NOTE_LIMITS.files),
    decisions: [],
    openQuestions: [
      "What the task is and how far it got: the source agent wrote no note, so confirm with the user when the terminal excerpt does not make it clear.",
    ],
    source,
  };
}

// ---- entry point ---------------------------------------------------------------

export interface BuiltHandoffNote {
  note: HandoffNote;
  origin: HandoffNoteOrigin;
  /** Why the agent's note is missing; null when the agent wrote it. */
  fallbackReason: NoteRequestFailure | null;
  evidence: HandoffEvidence;
}

export interface BuildNoteOptions extends Omit<NoteRequestOptions, "source"> {
  /** Model the source session runs, when known. */
  model?: string | null;
  /** Skip the agent and assemble the note (tests, or a caller that knows the agent cannot answer). */
  skipAgent?: boolean;
  /** Evidence collected earlier (the handoff collects git state for its warning). */
  evidence?: HandoffEvidence;
}

/** The note of `session`: from the agent when it answers in time, machine-assembled otherwise. */
export async function buildHandoffNote(session: HandoffSourceSession, options: BuildNoteOptions = {}): Promise<BuiltHandoffNote> {
  const source: HandoffSource = { driver: session.driverName, model: options.model ?? null, sessionId: session.id };
  const result: NoteRequestResult = options.skipAgent
    ? { ok: false, reason: "not_idle" }
    : await requestNoteFromAgent(session, { ...options, source });
  // Git state after the agent answered, so it reflects the tree the next agent gets.
  const evidence = options.evidence ?? (await collectEvidence(session.cwd));
  if (result.ok) return { note: result.note, origin: "agent", fallbackReason: null, evidence };
  const withScreen = { ...evidence, screenTail: readScreenTail(session) };
  return {
    note: buildFallbackNote(source, session.cwd, withScreen),
    origin: "machine",
    fallbackReason: result.reason,
    evidence: withScreen,
  };
}
