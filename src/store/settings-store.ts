import { createStore } from "zustand/vanilla";
import {
  loadConfig,
  saveConfig,
  readStoredTokens,
  type AppConfig,
  type StoredTokens,
  type WorkspaceConfig,
} from "../config/config.js";

export interface SettingsState {
  config: AppConfig;
  loaded: boolean;

  load: () => void;
  /**
   * Write the config file. Sign-in tokens are taken from the file, not from
   * memory, unless `writeTokens` is set: another Flaio process may have
   * refreshed them since this one read them, and writing a stale pair back
   * would sign every process out.
   */
  save: (opts?: { writeTokens?: boolean }) => void;
  /** Adopt the sign-in tokens currently on disk. Does not write. */
  reloadTokens: () => StoredTokens | null;
  update: (patch: Partial<AppConfig>) => void;
  updateConnector: (
    name: "slack",
    patch: Record<string, unknown>,
  ) => void;
  updateUi: (patch: Record<string, unknown>) => void;
  updateRelay: (patch: Record<string, unknown>) => void;
  /** Store the workspace choice (`flaio workspace use`); an empty object means personal. */
  setWorkspace: (workspace: WorkspaceConfig) => void;
}

export const settingsStore = createStore<SettingsState>((set, get) => ({
  config: loadConfig(),
  loaded: false,

  load: () => {
    const config = loadConfig();
    set({ config, loaded: true });
  },

  save: (opts) => {
    if (!opts?.writeTokens) get().reloadTokens();
    saveConfig(get().config);
  },

  reloadTokens: () => {
    const stored = readStoredTokens();
    if (!stored) return null;
    const { relay } = get().config;
    if (relay.authToken !== stored.authToken || relay.refreshToken !== stored.refreshToken) {
      set((prev) => ({
        config: {
          ...prev.config,
          relay: {
            ...prev.config.relay,
            authToken: stored.authToken,
            refreshToken: stored.refreshToken,
          },
        },
      }));
    }
    return stored;
  },

  update: (patch) => {
    set((prev) => ({
      config: { ...prev.config, ...patch },
    }));
    get().save();
  },

  updateConnector: (name, patch) => {
    set((prev) => ({
      config: {
        ...prev.config,
        connectors: {
          ...prev.config.connectors,
          [name]: {
            ...prev.config.connectors[name],
            ...patch,
          },
        },
      },
    }));
    get().save();
  },

  updateUi: (patch) => {
    set((prev) => ({
      config: {
        ...prev.config,
        ui: {
          ...prev.config.ui,
          ...patch,
        },
      },
    }));
    get().save();
  },

  updateRelay: (patch) => {
    set((prev) => ({
      config: {
        ...prev.config,
        relay: {
          ...prev.config.relay,
          ...patch,
        },
      },
    }));
    get().save({
      writeTokens: "authToken" in patch || "refreshToken" in patch,
    });
  },

  setWorkspace: (workspace) => {
    set((prev) => ({
      config: { ...prev.config, workspace: { ...workspace } },
    }));
    get().save();
  },
}));
