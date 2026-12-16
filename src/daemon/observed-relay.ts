// ---------------------------------------------------------------------------
// Relay requests about observed sessions: the detected repository and the
// git info the relay asks for to detect it.
// ---------------------------------------------------------------------------

import type { RelayToCliMsg } from "../relay/relay-protocol.js";
import { readSummariesEnabled, type ObservedSessionsDeps, type RepoInfo } from "./observed-session-model.js";
import { gitInfoResultMessage } from "./observed-messages.js";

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
