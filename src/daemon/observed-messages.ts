// ---------------------------------------------------------------------------
// Relay messages of an observed session, built from its record (pure).
// ---------------------------------------------------------------------------

import { OBSERVED_ENTRYPOINT_MAX } from "../contracts/live-sessions.js";
import type { CliToRelayMsg } from "../relay/relay-protocol.js";
import type { TeamSharingSettings } from "../relay/team-sharing.js";
import type { EndedObservedSession, ObservedSession, SessionEndReason } from "./observed-session-model.js";
import type { GitRemoteInfo } from "./observed-session-model.js";

const SDK_ENTRYPOINTS: ReadonlySet<string> = new Set(["sdk-cli", "sdk-ts", "sdk-py"]);

export function registerMessage(
  session: ObservedSession,
  runnerId: string | undefined,
  sharing: TeamSharingSettings,
): CliToRelayMsg {
  return {
    type: "cli_register_session",
    sessionId: session.sessionId,
    driverName: "claude",
    displayName: "Claude Code",
    cwd: session.cwd,
    status: session.status?.agentStatus ?? "starting",
    cols: 80,
    rows: 24,
    interactive: !SDK_ENTRYPOINTS.has(session.entrypoint),
    kind: "observed",
    driver: "claude",
    agentLabel: "Claude Code · observed",
    observed: {
      claudeSessionId: session.claudeSessionId,
      ...(session.claudePid > 0 ? { claudePid: session.claudePid } : {}),
      ...(session.entrypoint ? { entrypoint: session.entrypoint.slice(0, OBSERVED_ENTRYPOINT_MAX) } : {}),
    },
    ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
    ...(runnerId ? { runnerId } : {}),
    ...sharing,
  };
}

/** The session's status; null before the first hook. */
export function statusMessage(session: ObservedSession): CliToRelayMsg | null {
  const s = session.status;
  if (!s) return null;
  return {
    type: "cli_session_status",
    sessionId: session.sessionId,
    status: s.agentStatus,
    detailedState: s.detailed.state,
    detailedDetail: "detail" in s.detailed ? s.detailed.detail : undefined,
    currentTool: s.toolName,
  };
}

/** The transcript totals; null while there are none. */
export function metadataMessage(session: ObservedSession): CliToRelayMsg | null {
  const m = session.metadata;
  if (Object.keys(m).length === 0) return null;
  return {
    type: "cli_session_metadata",
    sessionId: session.sessionId,
    modelId: m.model,
    totalCostUsd: m.costUsd,
    totalDurationMs: m.durationMs,
    totalLinesAdded: m.linesAdded,
    totalLinesRemoved: m.linesRemoved,
  };
}

/** The open attention set, with what left it since the last message. */
export function attentionMessage(session: ObservedSession): CliToRelayMsg {
  return {
    type: "cli_session_attention",
    sessionId: session.sessionId,
    attention: [...session.items.values()].map((i) => i.attention),
    ...(session.resolved.length > 0 ? { resolved: [...session.resolved] } : {}),
  };
}

export function gitInfoResultMessage(requestId: string, viewerId: string, info: GitRemoteInfo): CliToRelayMsg {
  return {
    type: "cli_git_info_result",
    requestId,
    viewerId,
    branch: info.branch,
    remoteUrl: info.remoteUrl,
    commits: [],
    changedFiles: 0,
    isClean: true,
    error: null,
  };
}

/** What the summary step gets for an ended session. */
export function endedSession(session: ObservedSession, endedAt: number, reason: SessionEndReason): EndedObservedSession {
  return {
    sessionId: session.sessionId,
    claudeSessionId: session.claudeSessionId,
    cwd: session.cwd,
    transcriptPath: session.transcriptPath,
    startedAt: session.startedAt,
    endedAt,
    reason,
    repo: session.repo,
    metadata: session.metadata,
  };
}
