import type { Command } from "commander";
import { shutdownAnalytics, trackCliEvent } from "../analytics/index.js";
import { printable } from "../confined/printable.js";
import type { ProductAgentOptions } from "../product-agent/run.js";

const INTERRUPTS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export async function runProductAgentCommand(options: ProductAgentOptions): Promise<number> {
  trackCliEvent("cli_command_executed", { command: "product-agent" });
  const { runProductAgent } = await import("../product-agent/run.js");
  const interrupt = new AbortController();
  const onSignal = (): void => interrupt.abort();
  INTERRUPTS.forEach((signal) => process.on(signal, onSignal));
  process.stdout.on("error", onSignal);
  return runProductAgent(options, { signal: interrupt.signal, interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY) })
    .catch((error: unknown) => {
      process.stderr.write(`${printable(error instanceof Error ? error.message : String(error))}\n`);
      return 1;
    })
    .finally(() => INTERRUPTS.forEach((signal) => process.removeListener(signal, onSignal)));
}

export function registerProductAgentCommand(program: Command): void {
  program
    .command("product-agent")
    .description("Pilot: answer questions about one of your products from its Flaio material (needs Claude Code)")
    .requiredOption("--product <id>", "Product to answer for")
    .option("--org <id>", "Organisation the product belongs to")
    .option("--model <model>", "Claude model to use")
    .action(async (options: ProductAgentOptions) => {
      const code = await runProductAgentCommand(options);
      await shutdownAnalytics().catch(() => undefined);
      process.exit(code);
    });
}
