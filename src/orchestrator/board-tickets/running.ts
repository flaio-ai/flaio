import { settingsStore } from "../../store/settings-store.js";
import { orchestratorStore } from "../orchestrator-store.js";

const isEnabled = (state: ReturnType<typeof settingsStore.getState>): boolean => state.config.orchestrator.enabled;
const isPhaseRunning = (state: ReturnType<typeof orchestratorStore.getState>): boolean => state.phase === "running";

/**
 * Whether held tickets can still be started here.
 * gone: switched off, ended, closed or failed for good.
 * away: starting, or restarting after a crash the supervisor recovers from. Also `off`, which
 * an enabled orchestrator only reaches when Flaio quits: nothing may be started then.
 */
export type OrchestratorPresence = "running" | "away" | "gone";

type Settings = ReturnType<typeof settingsStore.getState>;
type Orchestrator = ReturnType<typeof orchestratorStore.getState>;

function presenceOf(settings: Settings, orchestrator: Orchestrator): OrchestratorPresence {
  if (!isEnabled(settings) || orchestrator.phase === "stopped" || orchestrator.phase === "error") return "gone";
  return isPhaseRunning(orchestrator) ? "running" : "away";
}

/** Call `onChange` with each new presence. Returns the detach function. */
export function watchOrchestratorPresence(onChange: (presence: OrchestratorPresence) => void): () => void {
  const report = (now: OrchestratorPresence, before: OrchestratorPresence): void => {
    if (now !== before) onChange(now);
  };
  const offPhase = orchestratorStore.subscribe((state, prev) => {
    const settings = settingsStore.getState();
    report(presenceOf(settings, state), presenceOf(settings, prev));
  });
  const offSettings = settingsStore.subscribe((state, prev) => {
    const orchestrator = orchestratorStore.getState();
    report(presenceOf(state, orchestrator), presenceOf(prev, orchestrator));
  });
  return () => {
    offPhase();
    offSettings();
  };
}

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
