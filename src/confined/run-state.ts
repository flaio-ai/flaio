import { createStore, type StoreApi } from "zustand/vanilla";

export interface FinalEvent {
  subtype: string;
  isError: boolean;
  text: string;
  output: unknown;
}

export interface RunState {
  confirmed: boolean;
  problem: string | null;
  denied: string[];
  announced: Record<string, number>;
  admitted: Record<string, number>;
  model: string | null;
  final: FinalEvent | null;
  bytes: number;
  admit: (tool: string) => Promise<void>;
}

export type RunStateStore = StoreApi<RunState>;

export function createRunState(): RunStateStore {
  return createStore<RunState>((set, get, store) => ({
    confirmed: false,
    problem: null,
    denied: [],
    announced: {},
    admitted: {},
    model: null,
    final: null,
    bytes: 0,
    admit: (tool) => {
      const turn = (get().admitted[tool] ?? 0) + 1;
      set((state) => ({ admitted: { ...state.admitted, [tool]: turn } }));
      const isDue = (state: RunState) => state.confirmed && (state.announced[tool] ?? 0) >= turn;
      if (isDue(get())) return Promise.resolve();
      return new Promise((resolve) => {
        const stop = store.subscribe((state) => {
          if (!isDue(state)) return;
          stop();
          resolve();
        });
      });
    },
  }));
}
