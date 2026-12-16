import { useSyncExternalStore } from "react";
import { connectorStatusStore, type ConnectorBadge } from "../../store/connector-store.js";
import { relayStore } from "../../relay/relay-store.js";
import { settingsStore } from "../../store/settings-store.js";
import { noticeStore } from "../../store/notice-store.js";
import { extractUidFromToken } from "../../relay/relay-auth.js";
import { workspaceStatusLabel } from "../../account/workspace-selection.js";

export function useConnectorBadges(): ConnectorBadge[] {
  return useSyncExternalStore(connectorStatusStore.subscribe, () => connectorStatusStore.getState().connectors);
}

export function useRelayState() {
  return useSyncExternalStore(relayStore.subscribe, () => relayStore.getState());
}

/** Label of the current workspace (Personal or the org's name); null when signed out. */
export function useWorkspaceLabel(): string | null {
  return useSyncExternalStore(settingsStore.subscribe, () => {
    const { config } = settingsStore.getState();
    const token = config.relay.authToken;
    return workspaceStatusLabel(config.workspace, token ? extractUidFromToken(token) : null);
  });
}

/** The current notice line (e.g. "Copied"), or null. */
export function useNotice() {
  return useSyncExternalStore(noticeStore.subscribe, () => noticeStore.getState().notice);
}

/** The user's setting to show session cost. */
export function useShowCost(): boolean {
  return useSyncExternalStore(settingsStore.subscribe, () => settingsStore.getState().config.ui.showCost);
}
