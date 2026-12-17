// ---------------------------------------------------------------------------
// Store action for the owner's team-sharing settings: save them, then register
// the live sessions again so the relay applies the change right away.
// ---------------------------------------------------------------------------

import type { TeamSharingSettings } from "../relay/team-sharing.js";
import { relayClient } from "./connector-store.js";
import { settingsStore } from "./settings-store.js";

export function updateTeamSharing(patch: Partial<TeamSharingSettings>): void {
  settingsStore.getState().updateRelay(patch);
  relayClient.resendTeamSharing();
}
