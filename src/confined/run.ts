import { randomBytes } from "node:crypto";
import { confinedEnv } from "./agent-env.js";
import { printable } from "./printable.js";
import { runAgentProcess, type ProcessEnd } from "./process.js";
import { createRunState, type RunState } from "./run-state.js";
import { agentToolName, claudeArgs, createRunDirectory, expectedTools } from "./spawn-files.js";
import { startToolHost } from "./tool-host.js";
import { preflightProblem } from "./version.js";
import type { ConfinedDeps, ConfinedLimits, ConfinedRequest, ConfinedResult } from "./types.js";

export const DEFAULT_LIMITS: ConfinedLimits = { timeoutMs: 10 * 60_000, maxTurns: 30, maxOutputBytes: 4 * 1024 * 1024 };

const TOOL_NAME = /^[a-z][a-z0-9_]{0,48}$/;

const defaultDeps = (): ConfinedDeps => ({ command: "claude", platform: process.platform, env: process.env });

const cannotConfine = (reason: string): ConfinedResult => ({
  status: "refused",
  reason: printable(`Flaio couldn't confine the agent: ${reason}. Nothing was run.`),
});

function resultOf(end: ProcessEnd, state: RunState, structured: boolean): ConfinedResult {
  const { problem, final, confirmed, model } = state;
  const deniedTools = state.denied;
  if (problem) return cannotConfine(problem);
  if (end.stopped) return { status: "failed", reason: end.stopped, detail: "The run was stopped", deniedTools };
  if (!confirmed) return cannotConfine(end.error ?? "it didn't report its tools. Check that Claude Code is signed in");
  if (final?.subtype === "error_max_turns") {
    return { status: "failed", reason: "turns", detail: "The run used all its turns", deniedTools };
  }
  if (!final || final.isError || final.subtype !== "success") {
    const detail = printable(final?.text.slice(0, 300) ?? "") || "Claude Code ended without a result";
    return { status: "failed", reason: "agent_error", detail, deniedTools };
  }
  if (structured && final.output === null) {
    return { status: "failed", reason: "agent_error", detail: "The agent gave no structured output", deniedTools };
  }
  return { status: "completed", text: final.text, output: final.output, deniedTools, model };
}

async function execute(request: ConfinedRequest, deps: ConfinedDeps): Promise<ConfinedResult> {
  const limits = { ...DEFAULT_LIMITS, ...request.limits };
  const directory = createRunDirectory();
  const state = createRunState();
  const token = randomBytes(32).toString("hex");
  try {
    const close = request.tools.length
      ? await startToolHost(directory.socketPath, token, request.tools, state)
      : () => undefined;
    const expected = { tools: expectedTools(request), servesTools: request.tools.length > 0 };
    const end = await runAgentProcess(
      {
        command: deps.command,
        args: claudeArgs(request, directory, token, limits.maxTurns),
        cwd: request.cwd ?? directory.workingDirectory,
        env: confinedEnv(deps.env),
        prompt: request.prompt,
        limits,
        expected,
        signal: request.signal,
      },
      state,
    ).finally(close);
    return resultOf(end, state.getState(), request.outputSchema !== undefined);
  } finally {
    directory.remove();
  }
}

export function confinementPreflight(deps: Partial<ConfinedDeps> = {}): Promise<string | null> {
  const resolved = { ...defaultDeps(), ...deps };
  return preflightProblem({ ...resolved, env: confinedEnv(resolved.env) });
}

export async function runConfined(request: ConfinedRequest, deps: Partial<ConfinedDeps> = {}): Promise<ConfinedResult> {
  const resolved = { ...defaultDeps(), ...deps };
  const names = request.tools.map((tool) => tool.name);
  if (!names.every((name) => TOOL_NAME.test(name)) || new Set(names.map(agentToolName)).size !== names.length) {
    return cannotConfine("a tool name isn't valid");
  }
  const problem = await confinementPreflight(resolved);
  if (problem) return { status: "refused", reason: problem };
  return execute(request, resolved).catch((error: unknown) =>
    cannotConfine(error instanceof Error ? error.message : "setting up the run failed"),
  );
}
