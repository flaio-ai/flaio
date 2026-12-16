// `flaio runner --once`: the headless cloud runner (no TUI).

import type { Command } from "commander";
import { shutdownAnalytics } from "../analytics/index.js";

/** Runs the one job named by FLAIO_JOB_ID and exits with its code; exits 2 without --once. */
export async function runRunnerCommand(opts: { once?: boolean }): Promise<void> {
  if (!opts.once) {
    process.stderr.write("flaio runner: only --once is supported\n");
    process.exit(2);
  }
  const { runCloudRunnerOnce } = await import("../runner/command.js");
  const code = await runCloudRunnerOnce();
  await shutdownAnalytics().catch(() => {});
  process.exit(code);
}

export function registerRunnerCommand(program: Command): void {
  program
    .command("runner")
    .description("Headless cloud runner: run the one job named by FLAIO_JOB_ID, then exit (no TUI)")
    .option("--once", "Run exactly one job and exit (required)")
    .action(runRunnerCommand);
}
