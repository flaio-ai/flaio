import type { z } from "zod";

export interface ConfinedCallContext {
  deniedAttempts: number;
}

export interface ConfinedTool {
  name: string;
  description: string;
  input: z.ZodType;
  handle: (input: unknown, context: ConfinedCallContext) => Promise<string>;
}

export interface ConfinedLimits {
  timeoutMs: number;
  maxTurns: number;
  maxOutputBytes: number;
}

export interface ConfinedRequest {
  systemPrompt: string;
  prompt: string;
  tools: readonly ConfinedTool[];
  outputSchema?: Record<string, unknown>;
  cwd?: string;
  model?: string;
  limits?: Partial<ConfinedLimits>;
  signal?: AbortSignal;
}

export type ConfinedFailure = "timeout" | "aborted" | "output_limit" | "turns" | "agent_error";

export type ConfinedResult =
  | { status: "completed"; text: string; output: unknown; deniedTools: string[]; model: string | null }
  | { status: "refused"; reason: string }
  | { status: "failed"; reason: ConfinedFailure; detail: string; deniedTools: string[] };

export interface ConfinedDeps {
  command: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
}
