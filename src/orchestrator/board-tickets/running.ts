import { settingsStore } from "../../store/settings-store.js";
import { orchestratorStore } from "../orchestrator-store.js";

const isEnabled = (state: ReturnType<typeof settingsStore.getState>): boolean => state.config.orchestrator.enabled;
const isPhaseRunning = (state: ReturnType<typeof orchestratorStore.getState>): boolean => state.phase === "running";

/** True while this process has an enabled orchestrator whose session is up. */
export const isOrchestratorRunning = (): boolean =>
  isEnabled(settingsStore.getState()) && isPhaseRunning(orchestratorStore.getState());

/** Call `onChange` when the orchestrator starts or stops running. Returns the detach function. */
export function watchOrchestratorRunning(onChange: () => void): () => void {
  const offPhase = orchestratorStore.subscribe((state, prev) => {
    if (isPhaseRunning(state) !== isPhaseRunning(prev)) onChange();
  });
  const offSettings = settingsStore.subscribe((state, prev) => {
    if (isEnabled(state) !== isEnabled(prev)) onChange();
  });
  return () => {
    offPhase();
    offSettings();
  };
}
