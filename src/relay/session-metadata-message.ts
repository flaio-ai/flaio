// ---------------------------------------------------------------------------
// cli_session_metadata from what the agent reported (model, cost, lines,
// context window). Pure.
// ---------------------------------------------------------------------------

import type { SessionMetadata } from "../agents/session-metadata.js";
import type { CliToRelayMsg } from "./relay-protocol.js";

export function sessionMetadataMessage(sessionId: string, meta: SessionMetadata, showCost?: boolean): CliToRelayMsg {
  return {
    type: "cli_session_metadata",
    sessionId,
    modelId: meta.modelId,
    modelDisplayName: meta.modelDisplayName,
    totalCostUsd: meta.totalCostUsd,
    totalDurationMs: meta.totalDurationMs,
    totalLinesAdded: meta.totalLinesAdded,
    totalLinesRemoved: meta.totalLinesRemoved,
    usedPercentage: meta.contextWindow?.usedPercentage,
    contextTotalTokens: meta.contextWindow?.totalTokens,
    contextUsedTokens: meta.contextWindow?.usedTokens,
    ...(showCost === undefined ? {} : { showCost }),
  };
}
