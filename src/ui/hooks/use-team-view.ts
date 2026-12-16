import { useMemo } from "react";
import type { TeamState } from "../../relay/team/team-store.js";
import { buildLiveGroups, type PersonGroup } from "../team-rows.js";
import { buildTeamView, type TeamViewModel } from "../team-view-model.js";
import { clampSelection, STREAM_UNAVAILABLE_NOTE } from "../team-view-frame.js";
import { useLocalLive, useNeedsYou, useSessions, useTeamState } from "./use-team.js";

export interface TeamViewData {
  team: TeamState;
  groups: PersonGroup[];
  model: TeamViewModel;
  /** The selection kept on an existing entry. */
  selected: number;
}

/** The Team view's lines from the team, local and needs-you stores, live. */
export function useTeamView(rawSelected: number, width: number, now: number): TeamViewData {
  const team = useTeamState();
  const local = useLocalLive();
  const sessions = useSessions();
  const needs = useNeedsYou();

  // Upper bound of the entries (needs, local and streamed sessions).
  const selected = clampSelection(rawSelected, needs.length + sessions.length + team.sessions.length);

  const groups = useMemo(
    () => buildLiveGroups({ local: sessions, localAttention: local.attention, localPlan: local.plan, team: team.sessions, myUid: team.myUid }),
    [sessions, local.attention, local.plan, team.sessions, team.myUid],
  );

  const model = useMemo(
    () =>
      buildTeamView({
        needs,
        answered: team.answered,
        pending: team.pending,
        groups,
        selected,
        width,
        now,
        ...(team.error && team.sessions.length === 0 ? { emptyNote: STREAM_UNAVAILABLE_NOTE } : {}),
      }),
    [needs, team.answered, team.pending, team.error, team.sessions.length, groups, selected, width, now],
  );

  return { team, groups, model, selected };
}
