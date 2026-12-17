// ---------------------------------------------------------------------------
// Replace a loaded launchd agent. `launchctl bootout` returns while the old
// process is still shutting down, and `launchctl bootstrap` fails with an
// input/output error until it is gone, which would leave the agent unloaded.
// So: stop it, wait until launchd no longer knows it, then load the new file,
// trying again for the errors launchd gives while it is still busy.
// ---------------------------------------------------------------------------

import type { CommandResult, RunCommand } from "./global-setup.js";

export interface LaunchdAgent {
  /** `gui/<uid>`. */
  domain: string;
  label: string;
  plistPath: string;
}

type Wait = (ms: number) => Promise<void>;

/** Longer than the 20 s after which launchd kills a process that will not stop. */
export const UNLOAD_POLL_MS: readonly number[] = Array.from({ length: 100 }, () => 250);
export const BOOTSTRAP_RETRY_MS: readonly number[] = [500, 1000, 2000, 4000];

/** EIO and EALREADY: what bootstrap returns while the old agent is going away. */
const BUSY_CODES: readonly number[] = [5, 37];

function isLoaded(run: RunCommand, agent: LaunchdAgent): Promise<boolean> {
  return run("launchctl", ["print", `${agent.domain}/${agent.label}`]).then((r) => r.code === 0);
}

async function waitUntilUnloaded(run: RunCommand, agent: LaunchdAgent, wait: Wait): Promise<void> {
  await UNLOAD_POLL_MS.reduce<Promise<boolean>>(
    (previous, delay) => previous.then((loaded) => (loaded ? wait(delay).then(() => isLoaded(run, agent)) : false)),
    isLoaded(run, agent),
  );
}

function bootstrapWithRetry(run: RunCommand, agent: LaunchdAgent, wait: Wait): Promise<CommandResult> {
  const bootstrap = () => run("launchctl", ["bootstrap", agent.domain, agent.plistPath]);
  return BOOTSTRAP_RETRY_MS.reduce<Promise<CommandResult>>(
    (previous, delay) => previous.then((result) => (BUSY_CODES.includes(result.code) ? wait(delay).then(bootstrap) : result)),
    bootstrap(),
  );
}

/** Stop the agent when it is loaded and load its file. Returns the last bootstrap's result. */
export async function reloadLaunchdAgent(run: RunCommand, agent: LaunchdAgent, wait: Wait): Promise<CommandResult> {
  // Fails when the agent is not loaded yet, which is fine.
  await run("launchctl", ["bootout", `${agent.domain}/${agent.label}`]).catch(() => null);
  await waitUntilUnloaded(run, agent, wait);
  return bootstrapWithRetry(run, agent, wait);
}
