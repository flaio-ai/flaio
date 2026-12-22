import type { Command } from "commander";
import { shutdownAnalytics, trackCliEvent } from "../analytics/index.js";
import { printable } from "../confined/printable.js";
import { renderInvestigation } from "../investigate/render.js";

export interface InvestigateCliOptions {
  product?: string;
  incident?: string;
  model?: string;
  code: boolean;
  show?: string;
}

const ISSUE_ID = /^[1-9]\d{0,19}$/;

const print = (line: string): void => void process.stdout.write(`${printable(line)}\n`);
const complain = (line: string): void => void process.stderr.write(`${printable(line)}\n`);
const INTERRUPTS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

async function show(id: string, product: string | undefined): Promise<number> {
  const { showInvestigation } = await import("../investigate/investigate.js");
  const record = await showInvestigation(id, product);
  if (!record) complain("No such investigation, or you can't see its product.");
  else print(renderInvestigation(record));
  return record ? 0 : 1;
}

async function start(issueId: string | undefined, options: InvestigateCliOptions): Promise<number> {
  if (!issueId || !ISSUE_ID.test(issueId)) {
    complain("Give the numeric id of a Sentry issue: flaio investigate <issue-id>");
    return 2;
  }
  const { investigate } = await import("../investigate/investigate.js");
  const interrupt = new AbortController();
  const onSignal = (): void => interrupt.abort();
  INTERRUPTS.forEach((signal) => process.on(signal, onSignal));
  const { record, problem } = await investigate({
    issueId,
    product: options.product,
    incidentId: options.incident,
    model: options.model,
    useCode: options.code,
    cwd: process.cwd(),
    signal: interrupt.signal,
  }).finally(() => INTERRUPTS.forEach((signal) => process.removeListener(signal, onSignal)));
  if (record) print(renderInvestigation(record));
  else complain(`No finding. ${problem}`);
  return record ? 0 : 1;
}

export async function runInvestigateCommand(issueId: string | undefined, options: InvestigateCliOptions): Promise<number> {
  trackCliEvent("cli_command_executed", { command: "investigate" });
  const run = options.show ? show(options.show, options.product) : start(issueId, options);
  return run.catch((error: unknown) => {
    complain(error instanceof Error ? error.message : String(error));
    return 1;
  });
}

export function registerInvestigateCommand(program: Command): void {
  program
    .command("investigate [issue-id]")
    .description("Pilot: have a read-only agent look into a Sentry issue of one of your products (needs Claude Code)")
    .option("--product <id-or-name>", "Product the issue belongs to")
    .option("--incident <id>", "Flaio incident this investigation is about")
    .option("--model <model>", "Claude model to use")
    .option("--no-code", "Do not let the agent read the repository in this folder")
    .option("--show <investigation-id>", "Show a saved finding")
    .action(async (issueId: string | undefined, options: InvestigateCliOptions) => {
      const code = await runInvestigateCommand(issueId, options);
      await shutdownAnalytics().catch(() => undefined);
      process.exit(code);
    });
}
