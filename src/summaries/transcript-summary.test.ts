import { describe, expect, it } from "vitest";
import { isSummaryWorthy, SUMMARY_MIN_DURATION_MS } from "./index.js";
import { summaryMarkers } from "./summary-format.js";
import {
  claudeSummaryArgs,
  resolveAgentSessionId,
  runHeadless,
  summarizeFromTranscript,
  summaryRunEnv,
  type HeadlessRunRequest,
  type HeadlessRunResult,
  type TranscriptSummaryDeps,
  type TranscriptSummaryInput,
} from "./transcript-summary.js";

const NONCE = "0a0b0c0d";
const { begin, end } = summaryMarkers(NONCE);
const SID = "c2686771-f32e-44cf-a63d-25ce4b6f63bb";

function input(patch: Partial<TranscriptSummaryInput> = {}): TranscriptSummaryInput {
  return {
    transcriptPath: `/home/u/.claude/projects/p/${SID}.jsonl`,
    cwd: "/work/acme-api",
    driver: "claude",
    startedAt: 0,
    endedAt: 10 * 60_000,
    repoFullName: "acme/api",
    ...patch,
  };
}

function run(patch: Partial<HeadlessRunResult> = {}): HeadlessRunResult {
  return { stdout: "", exitCode: 0, timedOut: false, aborted: false, error: null, ...patch };
}

function deps(result: HeadlessRunResult, calls: HeadlessRunRequest[] = []): Partial<TranscriptSummaryDeps> {
  return {
    runHeadless: async (req) => {
      calls.push(req);
      return result;
    },
    transcriptExists: async () => true,
    newNonce: () => NONCE,
    claudeCommand: "claude",
    git: { collectGit: async () => ({ isGitRepo: true, branch: "main", statusEntries: [], changedPaths: [], dirty: false, diffStat: null, recentCommits: [] }), commitsSince: async () => ["Add parser"] },
  };
}

describe("summarizeFromTranscript", () => {
  it("resumes the agent headless with no tools and parses its answer", async () => {
    const calls: HeadlessRunRequest[] = [];
    const out = `${begin}\nAdded the parser\nPR: https://github.com/acme/api/pull/9\n${end}\n`;
    const result = await summarizeFromTranscript(input({ model: "claude-opus-5-5" }), deps(run({ stdout: out }), calls));
    expect(result).toEqual({ text: "Added the parser", origin: "agent", fallbackReason: null, prUrl: "https://github.com/acme/api/pull/9" });
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toBe("claude");
    expect(calls[0].cwd).toBe("/work/acme-api");
    expect(calls[0].args).toEqual([...claudeSummaryArgs(SID), "--model", "claude-opus-5-5"]);
    expect(calls[0].stdin).toContain("flaio-summary-begin-0a0b0c0d");
    expect(calls[0].env.FLAIO_SUMMARY_RUN).toBe("1");
  });

  it("falls back to git facts on timeout", async () => {
    const result = await summarizeFromTranscript(input(), deps(run({ timedOut: true, exitCode: null })));
    expect(result.origin).toBe("git");
    expect(result.fallbackReason).toBe("timeout");
    expect(result.text).toContain('1 commit(s): "Add parser".');
    expect(result.prUrl).toBeNull();
  });

  it("uses a late answer that still parses even after the deadline", async () => {
    const result = await summarizeFromTranscript(input(), deps(run({ timedOut: true, stdout: `${begin}\nlate but fine\n${end}` })));
    expect(result).toMatchObject({ origin: "agent", text: "late but fine" });
  });

  it("falls back when the run fails, the answer does not parse, or it was aborted", async () => {
    expect((await summarizeFromTranscript(input(), deps(run({ exitCode: 1 })))).fallbackReason).toBe("agent_failed");
    expect((await summarizeFromTranscript(input(), deps(run({ error: "spawn claude ENOENT", exitCode: null })))).fallbackReason).toBe("agent_failed");
    expect((await summarizeFromTranscript(input(), deps(run({ stdout: "I refuse" })))).fallbackReason).toBe("parse_failed");
    expect((await summarizeFromTranscript(input(), deps(run({ aborted: true })))).fallbackReason).toBe("aborted");
    const ctl = new AbortController();
    ctl.abort();
    const calls: HeadlessRunRequest[] = [];
    expect((await summarizeFromTranscript(input({ signal: ctl.signal }), deps(run(), calls))).fallbackReason).toBe("aborted");
    expect(calls).toHaveLength(0);
  });

  it("does not run the agent for another driver or a missing transcript", async () => {
    const calls: HeadlessRunRequest[] = [];
    expect((await summarizeFromTranscript(input({ driver: "codex" }), deps(run(), calls))).fallbackReason).toBe("unsupported_driver");
    const missing = { ...deps(run(), calls), transcriptExists: async () => false };
    expect((await summarizeFromTranscript(input(), missing)).fallbackReason).toBe("no_transcript");
    expect((await summarizeFromTranscript(input({ transcriptPath: "" }), deps(run(), calls))).fallbackReason).toBe("no_transcript");
    expect(calls).toHaveLength(0);
  });

  it("never rejects, even when the runner throws", async () => {
    const throwing = { ...deps(run()), runHeadless: async () => Promise.reject(new Error("boom")) };
    await expect(summarizeFromTranscript(input(), throwing)).resolves.toMatchObject({ origin: "git", fallbackReason: "agent_failed" });
  });
});

describe("arguments and environment", () => {
  it("only resumes a plain session id (no option injection)", () => {
    expect(resolveAgentSessionId(`/x/${SID}.jsonl`)).toBe(SID);
    expect(resolveAgentSessionId("/x/whatever.jsonl", SID)).toBe(SID);
    expect(resolveAgentSessionId("/x/--evil.jsonl")).toBeNull();
    expect(resolveAgentSessionId("/x/a b.jsonl")).toBeNull();
  });

  it("passes only a well-formed model", () => {
    expect(claudeSummaryArgs(SID, "--dangerously-skip-permissions")).not.toContain("--model");
    expect(claudeSummaryArgs(SID)).toEqual(expect.arrayContaining(["--fork-session", "--no-session-persistence", "--tools", "", "--strict-mcp-config"]));
  });

  it("strips Flaio's sideband variables and marks the run", () => {
    const env = summaryRunEnv({ PATH: "/bin", FLAIO_SIDEBAND_DIR: "/tmp/sb", FLAIO_SESSION_ID: "s1", HOME: "/h" });
    expect(env).toEqual({ PATH: "/bin", HOME: "/h", FLAIO_SUMMARY_RUN: "1" });
  });
});

describe("runHeadless (real process)", () => {
  it("feeds stdin and collects stdout", async () => {
    const result = await runHeadless({
      command: process.execPath,
      args: ["-e", "process.stdin.pipe(process.stdout)"],
      cwd: process.cwd(),
      env: process.env,
      stdin: "hello summary",
      timeoutMs: 10_000,
    });
    expect(result).toMatchObject({ stdout: "hello summary", exitCode: 0, timedOut: false, error: null });
  });

  it("stops a run that overstays its deadline", async () => {
    const result = await runHeadless({
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 30000)"],
      cwd: process.cwd(),
      env: process.env,
      stdin: "",
      timeoutMs: 200,
    });
    expect(result.timedOut).toBe(true);
  });

  it("reports a command that is not installed", async () => {
    const result = await runHeadless({
      command: "flaio-k3-definitely-not-installed",
      args: [],
      cwd: process.cwd(),
      env: process.env,
      stdin: "",
      timeoutMs: 1_000,
    });
    expect(result.error).toMatch(/ENOENT/);
  });
});

describe("isSummaryWorthy", () => {
  it("needs five minutes or a commit, and never for a handed-off session", () => {
    expect(isSummaryWorthy({ startedAt: 0, endedAt: SUMMARY_MIN_DURATION_MS, commitCount: 0 })).toBe(true);
    expect(isSummaryWorthy({ startedAt: 0, endedAt: SUMMARY_MIN_DURATION_MS - 1, commitCount: 0 })).toBe(false);
    expect(isSummaryWorthy({ startedAt: 0, endedAt: 1_000, commitCount: 1 })).toBe(true);
    expect(isSummaryWorthy({ startedAt: 0, endedAt: SUMMARY_MIN_DURATION_MS * 10, commitCount: 3, handedOff: true })).toBe(false);
  });
});
