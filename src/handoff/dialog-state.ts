// ---------------------------------------------------------------------------
// State of the "Hand off to…" dialog, kept apart from the Ink component so the
// logic is tested without a terminal.
//
//   checking → agent → model → confirm → working → done
//        ↘ refused                          ↘ failed
// ---------------------------------------------------------------------------

import type { HandoffPreflight, HandoffRefusal, HandoffWarning } from "./handoff.js";

export type HandoffDialogStep = "checking" | "refused" | "agent" | "model" | "confirm" | "working" | "done" | "failed";

export interface DialogDriver {
  name: string;
  displayName: string;
  /** null while the installation check runs. */
  installed: boolean | null;
  models: { id: string; displayName: string }[];
}

/** Longest model list the dialog offers per agent. */
export const MAX_DIALOG_MODELS = 12;

export interface HandoffDialogState {
  step: HandoffDialogStep;
  drivers: DialogDriver[];
  driverIndex: number;
  /** 0 = the agent's default model; n = drivers[driverIndex].models[n - 1]. */
  modelIndex: number;
  stopSource: boolean;
  preflight: HandoffPreflight | null;
  refusal: HandoffRefusal | null;
  warnings: HandoffWarning[];
  /** Esc was pressed while the handoff runs. */
  cancelRequested: boolean;
  /** The dialog should be unmounted. */
  closed: boolean;
}

export type HandoffDialogEvent =
  | { type: "preflight"; preflight: HandoffPreflight }
  | { type: "installed"; name: string; installed: boolean }
  | { type: "up" }
  | { type: "down" }
  | { type: "enter" }
  | { type: "toggle_stop" }
  | { type: "escape" }
  | { type: "succeeded"; warnings: HandoffWarning[] }
  | { type: "failed"; refusal: HandoffRefusal };

export function initialHandoffDialogState(drivers: Omit<DialogDriver, "installed">[]): HandoffDialogState {
  return {
    step: "checking",
    drivers: drivers.map((d) => ({ ...d, models: d.models.slice(0, MAX_DIALOG_MODELS), installed: null })),
    driverIndex: 0,
    modelIndex: 0,
    stopSource: false,
    preflight: null,
    refusal: null,
    warnings: [],
    cancelRequested: false,
    closed: false,
  };
}

function installedIndices(state: HandoffDialogState): number[] {
  return state.drivers.map((d, i) => (d.installed === true ? i : -1)).filter((i) => i >= 0);
}

/** True while an installation check is still running. */
export function isCheckingDrivers(state: HandoffDialogState): boolean {
  return state.drivers.some((d) => d.installed === null);
}

/** Keep the cursor on an installed agent. */
function snapDriver(state: HandoffDialogState): HandoffDialogState {
  const installed = installedIndices(state);
  if (installed.length === 0 || installed.includes(state.driverIndex)) return state;
  return { ...state, driverIndex: installed[0] };
}

/** The choice the dialog would hand off with. */
export function selectedHandoffTarget(state: HandoffDialogState): { driver: string; model: string | null; stopSource: boolean } | null {
  const driver = state.drivers[state.driverIndex];
  if (!driver || driver.installed !== true) return null;
  const model = state.modelIndex > 0 ? (driver.models[state.modelIndex - 1]?.id ?? null) : null;
  return { driver: driver.name, model, stopSource: state.stopSource };
}

export function handoffDialogReducer(state: HandoffDialogState, event: HandoffDialogEvent): HandoffDialogState {
  if (state.closed) return state;

  switch (event.type) {
    case "preflight": {
      if (state.step !== "checking") return state;
      if (event.preflight.refusal) return { ...state, step: "refused", preflight: event.preflight, refusal: event.preflight.refusal };
      return snapDriver({ ...state, step: "agent", preflight: event.preflight });
    }
    case "installed": {
      const drivers = state.drivers.map((d) => (d.name === event.name ? { ...d, installed: event.installed } : d));
      return snapDriver({ ...state, drivers });
    }
    case "up":
    case "down": {
      const delta = event.type === "down" ? 1 : -1;
      if (state.step === "agent") {
        const installed = installedIndices(state);
        const next = delta > 0 ? installed.find((i) => i > state.driverIndex) : [...installed].reverse().find((i) => i < state.driverIndex);
        return next === undefined ? state : { ...state, driverIndex: next };
      }
      if (state.step === "model") {
        const count = (state.drivers[state.driverIndex]?.models.length ?? 0) + 1;
        const next = state.modelIndex + delta;
        return next < 0 || next >= count ? state : { ...state, modelIndex: next };
      }
      return state;
    }
    case "enter": {
      if (state.step === "agent") {
        const driver = state.drivers[state.driverIndex];
        if (!driver || driver.installed !== true) return state;
        // An agent without a model list goes straight to the confirmation.
        return { ...state, step: driver.models.length > 0 ? "model" : "confirm", modelIndex: 0 };
      }
      if (state.step === "model") return { ...state, step: "confirm" };
      if (state.step === "confirm") return selectedHandoffTarget(state) ? { ...state, step: "working", cancelRequested: false } : state;
      if (state.step === "done" || state.step === "failed" || state.step === "refused") return { ...state, closed: true };
      return state;
    }
    case "toggle_stop":
      return state.step === "confirm" ? { ...state, stopSource: !state.stopSource } : state;
    case "escape": {
      // A running handoff is cancelled first; the dialog closes when it settles.
      if (state.step === "working") return { ...state, cancelRequested: true };
      return { ...state, closed: true };
    }
    case "succeeded": {
      if (state.step !== "working") return state;
      // Nothing to tell: go straight to the new session.
      if (event.warnings.length === 0) return { ...state, step: "done", closed: true };
      return { ...state, step: "done", warnings: event.warnings };
    }
    case "failed": {
      if (state.step !== "working") return state;
      if (event.refusal === "cancelled") return { ...state, closed: true };
      return { ...state, step: "failed", refusal: event.refusal };
    }
  }
}
