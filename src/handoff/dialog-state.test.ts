import { describe, expect, it } from "vitest";
import {
  handoffDialogReducer,
  initialHandoffDialogState,
  isCheckingDrivers,
  MAX_DIALOG_MODELS,
  selectedHandoffTarget,
  type HandoffDialogEvent,
  type HandoffDialogState,
} from "./dialog-state.js";

const drivers = [
  { name: "claude", displayName: "Claude Code", models: [{ id: "opus", displayName: "Opus" }, { id: "sonnet", displayName: "Sonnet" }] },
  { name: "codex", displayName: "Codex CLI", models: [{ id: "gpt", displayName: "GPT" }] },
  { name: "gemini", displayName: "Gemini CLI", models: [] },
];
const ok = { refusal: null, dirty: false, agentCanWriteNote: true };

function run(state: HandoffDialogState, ...events: HandoffDialogEvent[]): HandoffDialogState {
  return events.reduce(handoffDialogReducer, state);
}

function ready(installed: Record<string, boolean> = { claude: true, codex: true, gemini: true }): HandoffDialogState {
  return run(
    initialHandoffDialogState(drivers),
    { type: "preflight", preflight: ok },
    ...Object.entries(installed).map(([name, value]): HandoffDialogEvent => ({ type: "installed", name, installed: value })),
  );
}

describe("handoff dialog state", () => {
  it("starts by checking and shows a refusal instead of the picker", () => {
    const initial = initialHandoffDialogState(drivers);
    expect(initial.step).toBe("checking");
    expect(isCheckingDrivers(initial)).toBe(true);
    // Keys do nothing until the check is back.
    expect(run(initial, { type: "enter" }, { type: "down" }).step).toBe("checking");

    const refused = run(initial, { type: "preflight", preflight: { refusal: "source_waiting_permission", dirty: false, agentCanWriteNote: false } });
    expect(refused).toMatchObject({ step: "refused", refusal: "source_waiting_permission" });
    expect(run(refused, { type: "enter" }).closed).toBe(true);
  });

  it("only installed agents can be selected", () => {
    const state = ready({ claude: false, codex: true, gemini: true });
    expect(isCheckingDrivers(state)).toBe(false);
    // The cursor snaps to the first installed agent.
    expect(state.driverIndex).toBe(1);
    expect(run(state, { type: "up" }).driverIndex).toBe(1);
    expect(run(state, { type: "down" }).driverIndex).toBe(2);
    expect(run(state, { type: "down" }, { type: "down" }).driverIndex).toBe(2);

    const none = ready({ claude: false, codex: false, gemini: false });
    expect(selectedHandoffTarget(none)).toBeNull();
    expect(run(none, { type: "enter" }).step).toBe("agent");
  });

  it("walks agent → model → confirm → working with the chosen target", () => {
    let state = run(ready(), { type: "down" }, { type: "enter" });
    expect(state).toMatchObject({ step: "model", driverIndex: 1, modelIndex: 0 });
    // Index 0 is the agent's default model.
    expect(selectedHandoffTarget(state)).toEqual({ driver: "codex", model: null, stopSource: false });
    state = run(state, { type: "up" }, { type: "down" }, { type: "down" });
    expect(state.modelIndex).toBe(1);
    state = run(state, { type: "enter" });
    expect(state.step).toBe("confirm");
    // The stop option only toggles on the confirmation step.
    state = run(state, { type: "toggle_stop" });
    expect(selectedHandoffTarget(state)).toEqual({ driver: "codex", model: "gpt", stopSource: true });
    expect(run(state, { type: "toggle_stop" }).stopSource).toBe(false);
    state = run(state, { type: "enter" });
    expect(state.step).toBe("working");
    // Further Enters do not start a second handoff.
    expect(run(state, { type: "enter" })).toBe(state);
    expect(run(ready(), { type: "toggle_stop" }).stopSource).toBe(false);
  });

  it("skips the model step for an agent without a model list", () => {
    const state = run(ready(), { type: "down" }, { type: "down" }, { type: "enter" });
    expect(state.step).toBe("confirm");
    expect(selectedHandoffTarget(state)).toEqual({ driver: "gemini", model: null, stopSource: false });
  });

  it("closes on success without warnings, and shows the warnings otherwise", () => {
    const working = run(ready(), { type: "enter" }, { type: "enter" }, { type: "enter" });
    expect(working.step).toBe("working");
    expect(run(working, { type: "succeeded", warnings: [] })).toMatchObject({ step: "done", closed: true });
    const warned = run(working, { type: "succeeded", warnings: ["uncommitted_changes", "machine_assembled"] });
    expect(warned).toMatchObject({ step: "done", closed: false, warnings: ["uncommitted_changes", "machine_assembled"] });
    expect(run(warned, { type: "enter" }).closed).toBe(true);
  });

  it("Esc cancels a running handoff and closes anything else", () => {
    const working = run(ready(), { type: "enter" }, { type: "enter" }, { type: "enter" });
    const cancelling = run(working, { type: "escape" });
    expect(cancelling).toMatchObject({ step: "working", cancelRequested: true, closed: false });
    expect(run(cancelling, { type: "failed", refusal: "cancelled" }).closed).toBe(true);
    // The handoff won the race: the result is still shown.
    expect(run(cancelling, { type: "succeeded", warnings: ["machine_assembled"] })).toMatchObject({ step: "done", closed: false });

    expect(run(ready(), { type: "escape" }).closed).toBe(true);
    expect(run(ready(), { type: "enter" }, { type: "escape" }).closed).toBe(true);
    // A closed dialog ignores everything.
    const closed = run(ready(), { type: "escape" });
    expect(run(closed, { type: "enter" }, { type: "succeeded", warnings: [] })).toBe(closed);
  });

  it("shows a failure and closes on Enter", () => {
    const working = run(ready(), { type: "enter" }, { type: "enter" }, { type: "enter" });
    const failed = run(working, { type: "failed", refusal: "driver_not_installed" });
    expect(failed).toMatchObject({ step: "failed", refusal: "driver_not_installed", closed: false });
    expect(run(failed, { type: "enter" }).closed).toBe(true);
    // Results that arrive outside the working step are ignored.
    expect(run(ready(), { type: "failed", refusal: "start_failed" }).step).toBe("agent");
  });

  it("offers a bounded number of models", () => {
    const many = Array.from({ length: 50 }, (_, i) => ({ id: `m${i}`, displayName: `Model ${i}` }));
    const state = initialHandoffDialogState([{ name: "claude", displayName: "Claude Code", models: many }]);
    expect(state.drivers[0].models).toHaveLength(MAX_DIALOG_MODELS);
  });
});
