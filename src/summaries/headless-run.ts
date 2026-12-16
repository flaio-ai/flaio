// ---------------------------------------------------------------------------
// One headless agent run for a session summary: spawn the command, feed the
// request on stdin, keep the tail of stdout, and stop the run at its deadline
// (SIGTERM, then SIGKILL after a grace period) or when the caller aborts.
// This is the child-process edge of the summaries module; the state it keeps
// lives in HeadlessRun and nowhere else.
// ---------------------------------------------------------------------------

import { spawn, type ChildProcess } from "node:child_process";

export const HEADLESS_RUN_LIMITS = {
  /** Grace between SIGTERM and SIGKILL when the run overstays. */
  killGraceMs: 2_000,
  /** Agent output kept for parsing (the tail). */
  maxOutputChars: 256 * 1024,
} as const;

export interface HeadlessRunRequest {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface HeadlessRunResult {
  stdout: string;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  /** Spawn error (e.g. the command is not installed). */
  error: string | null;
}

/** `output` plus `chunk`, cut to the newest half of `max` once it grows past `max`. */
export function appendOutputTail(output: string, chunk: string, max: number): string {
  const next = output + chunk;
  return next.length > max ? next.slice(-max / 2) : next;
}

function spawnChild(req: HeadlessRunRequest): { child: ChildProcess } | { error: string } {
  try {
    return { child: spawn(req.command, req.args, { cwd: req.cwd, env: req.env, stdio: ["pipe", "pipe", "ignore"] }) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

function killQuietly(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    child.kill(signal);
  } catch {
    // Already gone.
  }
}

/** The mutable state of one running child: output so far, deadline, abort and the kill timer. */
class HeadlessRun {
  private stdout = "";
  private settled = false;
  private timedOut = false;
  private aborted = false;
  private killTimer: NodeJS.Timeout | null = null;
  private readonly deadline: NodeJS.Timeout;

  constructor(
    private readonly req: HeadlessRunRequest,
    private readonly child: ChildProcess,
    private readonly resolve: (result: HeadlessRunResult) => void,
  ) {
    this.deadline = setTimeout(() => {
      this.timedOut = true;
      this.stop();
    }, req.timeoutMs);
    this.deadline.unref?.();
  }

  start(): void {
    if (this.req.signal?.aborted) this.onAbort();
    else this.req.signal?.addEventListener("abort", this.onAbort, { once: true });

    this.child.stdout?.setEncoding("utf8");
    this.child.stdout?.on("data", (chunk: string) => {
      this.stdout = appendOutputTail(this.stdout, chunk, HEADLESS_RUN_LIMITS.maxOutputChars);
    });
    this.child.on("error", (err) => this.finish(null, err.message));
    this.child.on("close", (code) => this.finish(code, null));
    this.child.stdin?.on("error", () => {
      // The child exited before reading its input; "close" reports it.
    });
    this.child.stdin?.end(this.req.stdin);
  }

  private readonly onAbort = (): void => {
    this.aborted = true;
    this.stop();
  };

  private stop(): void {
    killQuietly(this.child, "SIGTERM");
    this.killTimer = setTimeout(() => killQuietly(this.child, "SIGKILL"), HEADLESS_RUN_LIMITS.killGraceMs);
    this.killTimer.unref?.();
  }

  private finish(exitCode: number | null, error: string | null): void {
    if (this.settled) return;
    this.settled = true;
    clearTimeout(this.deadline);
    if (this.killTimer) clearTimeout(this.killTimer);
    this.req.signal?.removeEventListener("abort", this.onAbort);
    this.resolve({ stdout: this.stdout, exitCode, timedOut: this.timedOut, aborted: this.aborted, error });
  }
}

/** Spawn a process, feed it stdin, collect stdout (tail), and stop it at the deadline. Never rejects. */
export function runHeadless(req: HeadlessRunRequest): Promise<HeadlessRunResult> {
  return new Promise((resolve) => {
    const spawned = spawnChild(req);
    if ("error" in spawned) {
      resolve({ stdout: "", exitCode: null, timedOut: false, aborted: false, error: spawned.error });
      return;
    }
    new HeadlessRun(req, spawned.child, resolve).start();
  });
}
