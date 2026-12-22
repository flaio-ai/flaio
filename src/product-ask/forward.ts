import type { FlaioMcpToolName } from "../contracts/mcp-tools.js";
import { ASK_TIMEOUT_MS } from "./product-ask.js";
import { unanswered } from "./frame.js";

export const ASK_FORWARD_TIMEOUT_MS = ASK_TIMEOUT_MS + 5_000;
const TOOL_FORWARD_TIMEOUT_MS = 30_000;

export const forwardTimeoutMs = (tool: FlaioMcpToolName): number =>
  tool === "ask_product" ? ASK_FORWARD_TIMEOUT_MS : TOOL_FORWARD_TIMEOUT_MS;

export const unforwarded = (tool: FlaioMcpToolName, startedAt: number, now: number = Date.now()) =>
  tool === "ask_product"
    ? unanswered(now - startedAt >= ASK_FORWARD_TIMEOUT_MS ? "timed_out" : "not_available")
    : null;
