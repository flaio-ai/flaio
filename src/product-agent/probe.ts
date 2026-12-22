import type { ConfinedResult } from "../confined/index.js";
import { runProductPrompt, type RunOptions } from "./answer.js";
import { productPrompt } from "./prompt.js";

export const PROBE_TIMEOUT_MS = 60_000;

const probeQuestion = productPrompt({
  origin: "agent",
  round: 1,
  expandable: [],
  material: "This is a start-up check. There is no material.",
  question: "Is anything known? Reply with status not_known and empty lists.",
});

const EXTRA_SERVER_HINT =
  " A claude.ai connector or an administrator's MCP server is being added to the run, so it can't be confined here.";
const SIGN_IN_HINT = " Check that Claude Code is signed in: run `claude`, then /login.";

export function probeProblem(result: ConfinedResult): string | null {
  if (result.status === "refused") {
    return `${result.reason}${result.reason.includes("another MCP server") ? EXTRA_SERVER_HINT : ""}`;
  }
  if (result.status === "failed") {
    const detail = result.detail ? `: ${result.detail}` : "";
    return `Claude Code couldn't complete the start-up check (${result.reason})${detail}.${SIGN_IN_HINT}`;
  }
  return result.deniedTools.length > 0 ? "The model tried to use a tool during the start-up check." : null;
}

export const probeConfinement = (options: Omit<RunOptions, "timeoutMs">): Promise<string | null> =>
  runProductPrompt(probeQuestion, { ...options, timeoutMs: PROBE_TIMEOUT_MS }).then(probeProblem);
