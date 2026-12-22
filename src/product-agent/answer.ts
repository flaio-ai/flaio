import { runConfined, type ConfinedDeps, type ConfinedResult } from "../confined/index.js";
import type { RelayProductQuestionMsg } from "../contracts/product-agent.js";
import { ProductOutput, productOutputJsonSchema } from "./output-schema.js";
import { PRODUCT_SYSTEM_PROMPT, productPrompt } from "./prompt.js";

export const OUTPUT_MAX_CHARS = 60_000;
const MAX_TURNS = 4;
const MAX_OUTPUT_BYTES = 512 * 1024;

export type AnswerOutcome =
  | { kind: "answer"; output: ProductOutput }
  | { kind: "failed"; reason: string }
  | { kind: "refused"; reason: string };

export interface RunOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  model?: string;
  deps?: Partial<ConfinedDeps>;
}

export const runProductPrompt = (prompt: string, { timeoutMs, signal, model, deps }: RunOptions): Promise<ConfinedResult> =>
  runConfined(
    {
      systemPrompt: PRODUCT_SYSTEM_PROMPT,
      prompt,
      tools: [],
      outputSchema: productOutputJsonSchema(),
      model,
      signal,
      limits: { timeoutMs, maxTurns: MAX_TURNS, maxOutputBytes: MAX_OUTPUT_BYTES },
    },
    deps,
  );

function settled(output: ProductOutput, { round, origin, expandable }: RelayProductQuestionMsg): ProductOutput {
  const needRefs = round === 1 ? output.needRefs.filter((ref) => expandable.includes(ref)) : [];
  const uncited = output.status === "answered" && output.cites.length === 0;
  return {
    ...output,
    status: uncited ? "not_known" : output.status,
    answer: uncited ? "" : output.answer,
    needRefs,
    proposals: origin === "person" && needRefs.length === 0 ? output.proposals : [],
  };
}

export function outcomeOf(result: ConfinedResult, question: RelayProductQuestionMsg): AnswerOutcome {
  if (result.status === "refused") return { kind: "refused", reason: result.reason };
  if (result.deniedTools.length > 0) return { kind: "failed", reason: "the model tried to use a tool, so the answer was discarded" };
  if (result.status === "failed") return { kind: "failed", reason: result.reason };
  const parsed = ProductOutput.safeParse(result.output);
  if (!parsed.success) return { kind: "failed", reason: "bad_output" };
  const output = settled(parsed.data, question);
  return JSON.stringify(output).length > OUTPUT_MAX_CHARS ? { kind: "failed", reason: "output_limit" } : { kind: "answer", output };
}

export const answerQuestion = (question: RelayProductQuestionMsg, options: RunOptions): Promise<AnswerOutcome> =>
  runProductPrompt(productPrompt(question), options).then((result) => outcomeOf(result, question));
