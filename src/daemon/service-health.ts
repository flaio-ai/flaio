// ---------------------------------------------------------------------------
// Did the service actually start? launchd and systemd accept a service file
// that cannot run (a missing binary, a bad path) and only show it later as a
// failed exit, so setup reads the service's state for a few seconds after
// starting it and reports a failure instead of claiming success.
// ---------------------------------------------------------------------------

export type ServiceState = { kind: "running" } | { kind: "failed"; detail: string } | { kind: "unknown" };

const RUNNING: ServiceState = { kind: "running" };
const UNKNOWN: ServiceState = { kind: "unknown" };

/** The state in `launchctl print gui/<uid>/<label>` output. */
export function launchdState(printOutput: string): ServiceState {
  if (/^\s*state = running\s*$/m.test(printOutput)) return RUNNING;
  const exit = /last exit code = (\d+)(?::\s*([^\n]+))?/.exec(printOutput);
  if (exit && exit[1] !== "0") return { kind: "failed", detail: `exit code ${exit[1]}${exit[2] ? ` (${exit[2].trim()})` : ""}` };
  return UNKNOWN;
}

function showProperties(output: string): Record<string, string> {
  return Object.fromEntries(
    output
      .split("\n")
      .map((line) => line.trim().split("="))
      .filter((parts) => parts.length >= 2)
      .map(([key, ...rest]) => [key, rest.join("=")]),
  );
}

/**
 * The state in `systemctl --user show -p ActiveState,SubState,ExecMainStatus`
 * output. A unit that keeps failing sits in `auto-restart` between tries
 * (Restart=on-failure), which counts as failed.
 */
export function systemdState(showOutput: string): ServiceState {
  const props = showProperties(showOutput);
  const status = props.ExecMainStatus && props.ExecMainStatus !== "0" ? `, exit status ${props.ExecMainStatus}` : "";
  if (props.ActiveState === "active" && props.SubState === "running") return RUNNING;
  if (props.ActiveState === "failed" || props.SubState === "auto-restart") {
    return { kind: "failed", detail: `systemd reports ${props.ActiveState}/${props.SubState}${status}` };
  }
  return UNKNOWN;
}

/** Wait between reads: the daemon needs a moment to start (or to fail). */
export const SERVICE_CHECK_DELAYS_MS: readonly number[] = [1000, 2000, 3000];

/** Read the state after each delay until it runs; the last state read otherwise. */
export function settleServiceState(
  read: () => Promise<ServiceState>,
  wait: (ms: number) => Promise<void>,
  delays: readonly number[] = SERVICE_CHECK_DELAYS_MS,
): Promise<ServiceState> {
  return delays.reduce<Promise<ServiceState>>(
    (previous, delay) => previous.then((state) => (state.kind === "running" ? state : wait(delay).then(read))),
    Promise.resolve(UNKNOWN),
  );
}

/** A warning when the service failed to start; none when it runs or the state is unknown. */
export function serviceStartWarnings(state: ServiceState, logPath: string): string[] {
  return state.kind === "failed" ? [`The flaio daemon did not start (${state.detail}). See ${logPath}.`] : [];
}
