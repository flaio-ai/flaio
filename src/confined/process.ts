import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { parseEvent, recordEvent, type Expectation } from "./stream.js";
import type { RunStateStore } from "./run-state.js";
import type { ConfinedFailure, ConfinedLimits } from "./types.js";

export interface AgentProcess {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  prompt: string;
  limits: ConfinedLimits;
  expected: Expectation;
  signal?: AbortSignal;
}

export interface ProcessEnd {
  stopped: ConfinedFailure | null;
  exitCode: number | null;
  error: string | null;
}

const KILL_GRACE_MS = 2_000;

function stop(child: ChildProcess): void {
  child.kill("SIGTERM");
  setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS).unref();
}

export function runAgentProcess(run: AgentProcess, state: RunStateStore): Promise<ProcessEnd> {
  return new Promise((resolve) => {
    const child = spawn(run.command, run.args, { cwd: run.cwd, env: run.env, stdio: ["pipe", "pipe", "ignore"] });
    const stopped = new AbortController();
    const halt = (reason: ConfinedFailure | null): void => {
      if (stopped.signal.aborted) return;
      stopped.abort(reason);
      stop(child);
    };
    const onAbort = (): void => halt("aborted");
    const deadline = setTimeout(() => halt("timeout"), run.limits.timeoutMs);
    const finish = (exitCode: number | null, error: string | null): void => {
      clearTimeout(deadline);
      run.signal?.removeEventListener("abort", onAbort);
      const reason = stopped.signal.aborted ? (stopped.signal.reason as ConfinedFailure | null) : null;
      resolve({ stopped: reason, exitCode, error });
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      state.setState((current) => ({ bytes: current.bytes + chunk.length }));
      if (state.getState().bytes > run.limits.maxOutputBytes) halt("output_limit");
    });
    createInterface({ input: child.stdout! }).on("line", (line) => {
      const event = stopped.signal.aborted ? null : parseEvent(line);
      if (!event) return;
      recordEvent(state, event, run.expected);
      if (state.getState().problem) halt(null);
    });
    child.on("error", (error) => finish(null, error.message));
    child.on("close", (code) => finish(code, null));
    child.stdin?.on("error", () => halt("agent_error"));
    run.signal?.addEventListener("abort", onAbort, { once: true });
    if (run.signal?.aborted) onAbort();
    child.stdin?.end(run.prompt);
  });
}
