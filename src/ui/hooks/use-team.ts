import { useMemo, useSyncExternalStore } from "react";
import { appStore } from "../../store/app-store.js";
import { teamStore, type TeamState } from "../../relay/team/team-store.js";
import { localLiveStore, type LocalLiveState } from "../../relay/team/local-live.js";
import { buildNeedsYou, localSessionLabel, type NeedsYouItem } from "../../relay/team/needs-you.js";

export function useTeamState(): TeamState {
  return useSyncExternalStore(teamStore.subscribe, teamStore.getState);
}

export function useLocalLive(): LocalLiveState {
  return useSyncExternalStore(localLiveStore.subscribe, localLiveStore.getState);
}

export function useSessions() {
  return useSyncExternalStore(appStore.subscribe, () => appStore.getState().sessions);
}

/** Open items across your sessions and your teammates' (what the status bar counts). */
export function useNeedsYou(): NeedsYouItem[] {
  const team = useTeamState();
  const local = useLocalLive();
  const sessions = useSessions();
  return useMemo(
    () =>
      buildNeedsYou({
        local: sessions
          .filter((s) => (local.attention[s.id]?.length ?? 0) > 0)
          .map((s) => ({ sessionId: s.id, label: localSessionLabel(s), attention: local.attention[s.id] ?? [] })),
        team: team.sessions,
        myUid: team.myUid,
      }),
    [sessions, local.attention, team.sessions, team.myUid],
  );
}

