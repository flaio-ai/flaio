// ---------------------------------------------------------------------------
// Relay requests about observed sessions: the detected repository and the
// git info the relay asks for to detect it, team notes and web answers.
// ---------------------------------------------------------------------------

import type { RelayToCliMsg } from "../relay/relay-protocol.js";
import {
  patchSession,
  readSummariesEnabled,
  type ObservedEnv,
  type ObservedSessionsDeps,
  type RepoInfo,
} from "./observed-session-model.js";
import { gitInfoResultMessage } from "./observed-messages.js";
import { applyAnswer, sendAttention, type AnswerMsg } from "./observed-attention.js";
import { releaseContextWaiters, type TeamNotesCache } from "./observed-context.js";
import type { ObservedSessionIndex } from "./observed-index.js";

const REPO_DETECT_PREFIX = "repo-detect-";

/** The session a repo-detection request is for; null for any other request (never browse for a browser). */
export function repoDetectSessionId(requestId: string): string | null {
  return requestId.startsWith(REPO_DETECT_PREFIX) ? requestId.slice(REPO_DETECT_PREFIX.length) : null;
}

export function detectedRepo(msg: Extract<RelayToCliMsg, { type: "relay_repo_detected" }>): RepoInfo {
  return { orgId: msg.orgId, repoFullName: msg.repoFullName, summariesEnabled: readSummariesEnabled(msg) };
}

/** Read the git remote of `cwd` and send it to the relay; failures are logged. */
export function sendGitInfo(
  deps: Pick<ObservedSessionsDeps, "gitInfo" | "send" | "log">,
  cwd: string,
  requestId: string,
  viewerId: string,
): void {
  void deps
    .gitInfo(cwd)
    .then((info) => {
      deps.send(gitInfoResultMessage(requestId, viewerId, info));
    })
    .catch((err: unknown) => deps.log?.(`git info failed: ${err instanceof Error ? err.message : String(err)}`));
}

export interface ObservedRelayContext {
  sessions: ObservedSessionIndex;
  notes: TeamNotesCache;
  env: ObservedEnv;
  deps: Pick<ObservedSessionsDeps, "gitInfo" | "send" | "log">;
}

/** Messages from the relay for observed sessions. Returns true when handled. */
export function handleObservedRelayMessage(ctx: ObservedRelayContext, msg: RelayToCliMsg): boolean {
  switch (msg.type) {
    case "relay_answer_attention":
      onAnswer(ctx, msg);
      return true;
    case "relay_request_git_info":
      return onGitInfoRequest(ctx, msg.requestId, msg.viewerId);
    case "relay_repo_detected":
      return onRepoDetected(ctx, msg);
    case "relay_team_memory":
      return onTeamMemory(ctx, msg);
    default:
      return false;
  }
}

function onRepoDetected(ctx: ObservedRelayContext, msg: Extract<RelayToCliMsg, { type: "relay_repo_detected" }>): boolean {
  const session = ctx.sessions.get(msg.sessionId);
  if (!session) return false;
  patchSession(session, { repo: detectedRepo(msg) });
  return true;
}

function onTeamMemory(ctx: ObservedRelayContext, msg: Extract<RelayToCliMsg, { type: "relay_team_memory" }>): boolean {
  const session = ctx.sessions.get(msg.sessionId);
  if (!session) return false;
  const notes = [...msg.entries];
  const notesPrompt = msg.prompt || null;
  patchSession(session, { notes, notesPrompt });
  ctx.notes.remember(session.cwd, notes, msg.repoFullName || null, notesPrompt);
  releaseContextWaiters(session);
  return true;
}

function onAnswer(ctx: ObservedRelayContext, msg: AnswerMsg): void {
  const session = ctx.sessions.get(msg.sessionId);
  if (!session) {
    ctx.deps.log?.(`answer for unknown session ${msg.sessionId}`);
    return;
  }
  applyAnswer(ctx.env, session, msg);
  // The relay drops the item from its copy when it routes an answer: always
  // resend the real set, also when the answer could not be applied.
  sendAttention(ctx.env, session);
}

/** Answer the relay's repo detection for our own sessions only. */
function onGitInfoRequest(ctx: ObservedRelayContext, requestId: string, viewerId: string): boolean {
  const sessionId = repoDetectSessionId(requestId);
  const session = sessionId === null ? undefined : ctx.sessions.get(sessionId);
  if (!session || !session.cwd) return false;
  sendGitInfo(ctx.deps, session.cwd, requestId, viewerId);
  return true;
}
