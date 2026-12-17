// ---------------------------------------------------------------------------
// The owner's team-sharing settings, as sent with cli_register_session and as
// used to check answers from the web. Pure: callers pass the relay config.
// ---------------------------------------------------------------------------

import type { TeammateAnswerPolicy } from "./teammate-answers.js";

export interface TeamSharingSettings {
  allowTeammateTextAnswers: boolean;
  shareTerminalWithTeam: boolean;
}

/** The fields of cli_register_session that tell the relay what teammates may do. */
export function teamSharingFields(relay: TeamSharingSettings): TeamSharingSettings {
  return {
    allowTeammateTextAnswers: relay.allowTeammateTextAnswers,
    shareTerminalWithTeam: relay.shareTerminalWithTeam,
  };
}

/** The answer policy for a CLI signed in as `ownUid`. */
export function answerPolicyFor(relay: TeamSharingSettings, ownUid: string | null): TeammateAnswerPolicy {
  return { ownUid, allowTeammateTextAnswers: relay.allowTeammateTextAnswers };
}
