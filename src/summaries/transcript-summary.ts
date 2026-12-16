// ---------------------------------------------------------------------------
// Session summary from the agent itself, after the session ended.
//
// The agent CLI is resumed headless on its own session (the transcript stays
// on this machine; nothing of it is sent to Flaio) and asked the summary
// request (summary-format.ts). Its answer is parsed with the handoff note's
// marker scheme. Anything that goes wrong (unsupported driver, no transcript,
// timeout, a failed run, an unparseable answer) falls back to git facts, so
// the caller always gets a text.
//
// Claude Code only for now:
//   claude -p --resume <id> --fork-session --no-session-persistence
//          --tools "" --strict-mcp-config [--model <model>]
// with the request on stdin. --fork-session leaves the original session
// untouched, --no-session-persistence writes no new transcript, and with no
// tools and no MCP servers the run cannot change anything. The child gets
// FLAIO_SUMMARY_RUN=1 and none of Flaio's sideband variables, so Flaio's
// hooks (and the observed-sessions daemon) ignore it instead of reporting it
// as a new session.
//
// Used for sessions Flaio started (src/relay/session-summary.ts) and by the
// observed-sessions daemon for sessions it did not start.
// ---------------------------------------------------------------------------

import { stat } from "node:fs/promises";
import path from "node:path";
import { sanitizeSessionSummaryText, type SessionSummaryTextOrigin } from "../contracts/session-summary-text.js";
import { buildGitFactsSummary, type GitFactsDeps } from "./git-facts.js";
import { buildSummaryRequest, newSummaryNonce, parseSummaryAnswer } from "./summary-format.js";
import { HEADLESS_RUN_LIMITS, runHeadless, type HeadlessRunRequest, type HeadlessRunResult } from "./headless-run.js";

export { runHeadless, type HeadlessRunRequest, type HeadlessRunResult } from "./headless-run.js";

export const SUMMARY_RUN_ENV = "FLAIO_SUMMARY_RUN";

export const TRANSCRIPT_SUMMARY_DEFAULTS = {
  timeoutMs: 60_000,
  ...HEADLESS_RUN_LIMITS,
} as const;

/** Variables a Flaio-managed agent gets that must not reach the summary run. */
const STRIPPED_ENV = [
  "FLAIO_SIDEBAND_DIR",
  "CODE_RELAY_SIDEBAND_DIR",
  "FLAIO_SESSION_ID",
  "CODE_RELAY_SESSION_ID",
  "FLAIO_HOOK_SOCKET",
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
] as const;

export interface TranscriptSummaryInput {
  /** Local transcript (hook payload transcript_path). Read by the agent CLI only. */
  transcriptPath: string;
  /** Working directory of the session: the agent is resumed there, and git facts are read there. */
  cwd: string;
  /** Driver name ("claude"); any other driver gets the git facts. */
  driver: string;
  /** The agent CLI's session id; derived from the transcript file name when absent. */
  agentSessionId?: string | null;
  /** Model the session ran, passed to the resumed run when known. */
  model?: string | null;
  /** epoch ms */
  startedAt: number;
  /** epoch ms */
  endedAt: number;
  /** "owner/name": a PR url in the answer is kept only when it points there. */
  repoFullName?: string | null;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type SummaryFallbackReason =
  | "unsupported_driver"
  | "no_transcript"
  | "timeout"
  | "agent_failed"
  | "parse_failed"
  | "aborted";

export interface SummaryTextResult {
  /** At most five lines (sanitizeSessionSummaryText). */
  text: string;
  origin: SessionSummaryTextOrigin;
  /** Why the agent's text is missing; null when the agent wrote it. */
  fallbackReason: SummaryFallbackReason | null;
  /** Canonical GitHub PR url the agent named, when any. */
  prUrl: string | null;
}

export interface TranscriptSummaryDeps {
  runHeadless: (req: HeadlessRunRequest) => Promise<HeadlessRunResult>;
  transcriptExists: (p: string) => Promise<boolean>;
  newNonce: () => string;
  /** Command of the claude driver. */
  claudeCommand: string;
  git: Partial<GitFactsDeps>;
}

const AGENT_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/;

async function fileExists(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

const defaultDeps: TranscriptSummaryDeps = {
  runHeadless,
  transcriptExists: fileExists,
  newNonce: newSummaryNonce,
  claudeCommand: "claude",
  git: {},
};

/** Environment of the summary run: the user's, minus Flaio's sideband variables, plus the summary-run marker. */
export function summaryRunEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const stripped: ReadonlySet<string> = new Set(STRIPPED_ENV);
  const kept = Object.entries(base).filter(([key]) => !stripped.has(key));
  return { ...Object.fromEntries(kept), [SUMMARY_RUN_ENV]: "1" };
}

/** The agent session id to resume: the given one, or the transcript's file name. Null when neither is a plain id. */
export function resolveAgentSessionId(transcriptPath: string, agentSessionId?: string | null): string | null {
  const candidate = agentSessionId || path.basename(transcriptPath).replace(/\.jsonl$/i, "");
  return AGENT_SESSION_ID_RE.test(candidate) ? candidate : null;
}

/** Arguments of the headless claude run (the request goes on stdin). */
export function claudeSummaryArgs(agentSessionId: string, model?: string | null): string[] {
  const base = [
    "-p",
    "--resume",
    agentSessionId,
    "--fork-session",
    "--no-session-persistence",
    "--output-format",
    "text",
    "--tools",
    "",
    "--strict-mcp-config",
  ];
  return model && MODEL_RE.test(model) ? [...base, "--model", model] : base;
}

/**
 * The summary of an ended session, written by its own agent from its local
 * transcript, or git facts when that is not possible in time. Never rejects.
 */
export async function summarizeFromTranscript(
  input: TranscriptSummaryInput,
  deps: Partial<TranscriptSummaryDeps> = {},
): Promise<SummaryTextResult> {
  const d = { ...defaultDeps, ...deps };
  const fallback = async (reason: SummaryFallbackReason): Promise<SummaryTextResult> => {
    const text = await buildGitFactsSummary(
      { cwd: input.cwd, driver: input.driver, startedAt: input.startedAt, endedAt: input.endedAt },
      d.git,
    )
      .then(sanitizeSessionSummaryText)
      .catch(() => null);
    return {
      text: text ?? `The ${input.driver} agent's session ended (no summary from the agent).`,
      origin: "git",
      fallbackReason: reason,
      prUrl: null,
    };
  };

  try {
    if (input.signal?.aborted) return await fallback("aborted");
    if (input.driver !== "claude") return await fallback("unsupported_driver");
    const agentSessionId = resolveAgentSessionId(input.transcriptPath, input.agentSessionId);
    if (!agentSessionId || !input.transcriptPath || !(await d.transcriptExists(input.transcriptPath))) {
      return await fallback("no_transcript");
    }

    const nonce = d.newNonce();
    const run = await d.runHeadless({
      command: d.claudeCommand,
      args: claudeSummaryArgs(agentSessionId, input.model),
      cwd: input.cwd,
      env: summaryRunEnv(),
      stdin: buildSummaryRequest(nonce),
      timeoutMs: input.timeoutMs ?? TRANSCRIPT_SUMMARY_DEFAULTS.timeoutMs,
      signal: input.signal,
    });
    if (run.aborted) return await fallback("aborted");
    // A late answer that still parses is used even when the run overstayed.
    const parsed = parseSummaryAnswer(run.stdout, nonce, input.repoFullName);
    if (parsed.ok) return { text: parsed.text, origin: "agent", fallbackReason: null, prUrl: parsed.prUrl };
    if (run.timedOut) return await fallback("timeout");
    if (run.error !== null || run.exitCode !== 0) return await fallback("agent_failed");
    return await fallback("parse_failed");
  } catch {
    return await fallback("agent_failed");
  }
}
