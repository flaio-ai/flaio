import { createStore, type StoreApi } from "zustand/vanilla";
import type { InvestigationRecord } from "../contracts/investigation.js";

export interface SubmissionState {
  attempts: number;
  record: InvestigationRecord | null;
  problem: string | null;
  attempt: () => void;
  recorded: (record: InvestigationRecord) => void;
  note: (problem: string) => void;
  fail: (problem: string) => void;
}

export type SubmissionStore = StoreApi<SubmissionState>;

export const createSubmissionStore = (): SubmissionStore =>
  createStore<SubmissionState>((set) => ({
    attempts: 0,
    record: null,
    problem: null,
    attempt: () => set((state) => ({ attempts: state.attempts + 1 })),
    recorded: (record) => set({ record, problem: null }),
    note: (problem) => set({ problem }),
    fail: (problem) => set({ problem }),
  }));
