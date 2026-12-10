import React, { useEffect, useReducer, useRef } from "react";
import { Box, Text, useInput } from "ink";
import { getAllDrivers } from "../agents/agent-registry.js";
import type { BaseDriver } from "../agents/drivers/base-driver.js";
import {
  HandoffError,
  HANDOFF_REFUSAL_MESSAGES,
  HANDOFF_WARNING_MESSAGES,
  type HandoffPreflight,
  type HandoffResult,
} from "./handoff.js";
import {
  handoffDialogReducer,
  initialHandoffDialogState,
  isCheckingDrivers,
  selectedHandoffTarget,
} from "./dialog-state.js";
import { handoffSession, preflightHandoffSession } from "./runtime.js";

interface HandoffDialogProps {
  /** Session to hand off (the active one). */
  sourceSessionId: string;
  onClose: () => void;
  /** Test seams; default to the running CLI. */
  drivers?: BaseDriver[];
  preflight?: (sourceSessionId: string) => Promise<HandoffPreflight>;
  handoff?: (
    sourceSessionId: string,
    driver: string,
    model: string | null,
    options: { stopSource: boolean; signal: AbortSignal },
  ) => Promise<HandoffResult>;
}

// Names come from the driver registry and the model config: a small fixed set
// per run. They are cut to a fixed width so a long configured name cannot
// stretch the dialog.
const NAME_WIDTH = 40;
const clip = (text: string): string => (text.length > NAME_WIDTH ? `${text.slice(0, NAME_WIDTH - 1)}…` : text);

/**
 * "Hand off to…": pick the target agent, its model, and whether the source
 * session stops. Every string it renders is fixed or one of the clipped names
 * above (Ink keeps measured strings, so nothing unbounded is rendered).
 */
export function HandoffDialog({ sourceSessionId, onClose, drivers, preflight, handoff }: HandoffDialogProps): React.ReactElement {
  const [state, dispatch] = useReducer(handoffDialogReducer, undefined, () =>
    initialHandoffDialogState(
      (drivers ?? getAllDrivers()).map((d) => ({
        name: d.name,
        displayName: clip(d.displayName),
        models: d.listModels().map((m) => ({ id: m.id, displayName: clip(m.displayName) })),
      })),
    ),
  );
  const abortRef = useRef<AbortController | null>(null);
  const driversRef = useRef(drivers ?? getAllDrivers());

  // Guard rails and the shared-tree warning, and which agents are installed.
  useEffect(() => {
    let cancelled = false;
    (preflight ?? preflightHandoffSession)(sourceSessionId)
      .catch((): HandoffPreflight => ({ refusal: null, dirty: false, agentCanWriteNote: false }))
      .then((result) => {
        if (!cancelled) dispatch({ type: "preflight", preflight: result });
      });
    for (const driver of driversRef.current) {
      driver
        .checkInstalled()
        .catch(() => false)
        .then((installed) => {
          if (!cancelled) dispatch({ type: "installed", name: driver.name, installed });
        });
    }
    return () => {
      cancelled = true;
      abortRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceSessionId]);

  // Run the handoff when the user confirms.
  const working = state.step === "working";
  useEffect(() => {
    if (!working) return;
    const target = selectedHandoffTarget(state);
    if (!target) {
      dispatch({ type: "failed", refusal: "unknown_driver" });
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    (handoff ?? ((source, driver, model, options) => handoffSession(source, driver, model, options)))(
      sourceSessionId,
      target.driver,
      target.model,
      { stopSource: target.stopSource, signal: controller.signal },
    ).then(
      (result) => dispatch({ type: "succeeded", warnings: result.warnings }),
      (err: unknown) => dispatch({ type: "failed", refusal: err instanceof HandoffError ? err.code : "start_failed" }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [working]);

  useEffect(() => {
    if (state.cancelRequested) abortRef.current?.abort();
  }, [state.cancelRequested]);

  useEffect(() => {
    if (state.closed) onClose();
  }, [state.closed, onClose]);

  useInput((input, key) => {
    if (key.escape) dispatch({ type: "escape" });
    else if (key.upArrow) dispatch({ type: "up" });
    else if (key.downArrow) dispatch({ type: "down" });
    else if (key.return) dispatch({ type: "enter" });
    else if (input === " " || input === "s") dispatch({ type: "toggle_stop" });
  });

  const driver = state.drivers[state.driverIndex];
  const checking = isCheckingDrivers(state);
  const noneInstalled = !checking && state.drivers.every((d) => d.installed !== true);

  return (
    <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={2} paddingY={1} width={64}>
      <Text bold color="cyan">
        Hand off to…
      </Text>

      {state.step === "checking" && <Text dimColor>Checking the session…</Text>}

      {state.step === "refused" && state.refusal && (
        <Box flexDirection="column" marginTop={1}>
          <Text color="red">{HANDOFF_REFUSAL_MESSAGES[state.refusal]}</Text>
          <Box marginTop={1}>
            <Text dimColor>Enter or Esc to close</Text>
          </Box>
        </Box>
      )}

      {state.step === "agent" && (
        <Box flexDirection="column">
          <Text dimColor>Continue this session&apos;s task with another agent, in the same directory.</Text>
          <Box flexDirection="column" marginTop={1}>
            {state.drivers.map((d, i) => {
              const selected = i === state.driverIndex && d.installed === true;
              if (d.installed === true) {
                return (
                  <Text key={d.name}>
                    <Text color="cyan" bold={selected}>
                      {selected ? "▸ " : "  "}
                    </Text>
                    <Text bold={selected}>{d.displayName}</Text>
                  </Text>
                );
              }
              return (
                <Text key={d.name} dimColor>
                  {"  "}
                  {d.displayName}
                  {d.installed === null ? " (checking…)" : " (not installed)"}
                </Text>
              );
            })}
          </Box>
          {noneInstalled && <Text color="red">No agent is installed.</Text>}
          <Box marginTop={1}>
            <Text dimColor>↑↓ navigate · Enter select · Esc cancel</Text>
          </Box>
        </Box>
      )}

      {state.step === "model" && driver && (
        <Box flexDirection="column">
          <Text dimColor>Model:</Text>
          <Box flexDirection="column" marginTop={1}>
            <Text>
              <Text color="cyan" bold={state.modelIndex === 0}>
                {state.modelIndex === 0 ? "▸ " : "  "}
              </Text>
              <Text bold={state.modelIndex === 0}>Agent default</Text>
            </Text>
            {driver.models.map((m, i) => {
              const selected = state.modelIndex === i + 1;
              return (
                <Text key={m.id}>
                  <Text color="cyan" bold={selected}>
                    {selected ? "▸ " : "  "}
                  </Text>
                  <Text bold={selected}>{m.displayName}</Text>
                </Text>
              );
            })}
          </Box>
          <Box marginTop={1}>
            <Text dimColor>↑↓ navigate · Enter select · Esc cancel</Text>
          </Box>
        </Box>
      )}

      {state.step === "confirm" && driver && (
        <Box flexDirection="column">
          <Box marginTop={1}>
            <Box width={8}>
              <Text dimColor>Agent</Text>
            </Box>
            <Text>{driver.displayName}</Text>
          </Box>
          <Box>
            <Box width={8}>
              <Text dimColor>Model</Text>
            </Box>
            <Text>{state.modelIndex > 0 ? (driver.models[state.modelIndex - 1]?.displayName ?? "Agent default") : "Agent default"}</Text>
          </Box>
          <Box marginTop={1}>
            <Text>{state.stopSource ? "[x] " : "[ ] "}Stop this session after the handoff</Text>
          </Box>
          {state.preflight?.dirty && (
            <Box marginTop={1}>
              <Text color="yellow">{HANDOFF_WARNING_MESSAGES.uncommitted_changes}</Text>
            </Box>
          )}
          {state.preflight && !state.preflight.agentCanWriteNote && (
            <Box marginTop={1}>
              <Text color="yellow">The agent is busy, so Flaio will assemble the handoff note from the terminal and git.</Text>
            </Box>
          )}
          <Box marginTop={1}>
            <Text dimColor>Enter hand off · Space toggle stop · Esc cancel</Text>
          </Box>
        </Box>
      )}

      {state.step === "working" && (
        <Box flexDirection="column" marginTop={1}>
          <Text color="yellow">
            {state.cancelRequested ? "Cancelling…" : "Preparing the handoff note. The agent has up to 90 seconds to write it."}
          </Text>
          <Box marginTop={1}>
            <Text dimColor>Esc cancel</Text>
          </Box>
        </Box>
      )}

      {state.step === "done" && (
        <Box flexDirection="column" marginTop={1}>
          <Text color="green">Handed off. The new session is open.</Text>
          {state.warnings.map((w) => (
            <Text key={w} color="yellow">
              {HANDOFF_WARNING_MESSAGES[w]}
            </Text>
          ))}
          <Box marginTop={1}>
            <Text dimColor>Enter or Esc to close</Text>
          </Box>
        </Box>
      )}

      {state.step === "failed" && state.refusal && (
        <Box flexDirection="column" marginTop={1}>
          <Text color="red">{HANDOFF_REFUSAL_MESSAGES[state.refusal]}</Text>
          <Box marginTop={1}>
            <Text dimColor>Enter or Esc to close</Text>
          </Box>
        </Box>
      )}
    </Box>
  );
}
