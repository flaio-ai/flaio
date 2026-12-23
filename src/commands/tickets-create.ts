// `flaio tickets create`: file a ticket on the Flaio board from the terminal.

import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type { Command } from "commander";
import { trackCliEvent } from "../analytics/index.js";
import { createWorkItem, listProducts, listProductsForRepository } from "../api/work-item-client.js";
import { fetchWorkspaces } from "../api/workspace-client.js";
import { getCurrentUid } from "../relay/relay-auth.js";
import { settingsStore } from "../store/settings-store.js";
import { repositoryRemote } from "../work-items/repository-remote.js";
import { runTicketsCreate, type TicketsCreateDeps, type TicketsCreateOptions } from "./tickets-create-flow.js";

async function askOnTerminal(question: string, labels: readonly string[]): Promise<number | null> {
  const { askChoice } = await import("../ui/ask-choice.js");
  return askChoice(question, labels);
}

interface Terminal {
  stdin: { isTTY?: boolean };
  stdout: { isTTY?: boolean };
}

/** A person can answer a question: both ends are a terminal and the output is not for a program. */
export const canAskOnTerminal = ({ json }: Pick<TicketsCreateOptions, "json">, { stdin, stdout }: Terminal): boolean =>
  json !== true && stdin.isTTY === true && stdout.isTTY === true;

function defaultDeps(opts: TicketsCreateOptions): TicketsCreateDeps {
  if (!settingsStore.getState().loaded) settingsStore.getState().load();
  return {
    uid: getCurrentUid(),
    config: settingsStore.getState().config.workspace,
    cwd: process.cwd(),
    isInteractive: canAskOnTerminal(opts, process),
    fetchWorkspaces: () => fetchWorkspaces(),
    listProducts: (workspaceId) => listProducts(workspaceId),
    listProductsForRepository: (workspaceId, remoteUrl) => listProductsForRepository(workspaceId, remoteUrl),
    createWorkItem: (item, idempotencyKey) => createWorkItem(item, idempotencyKey),
    idempotencyKey: randomUUID(),
    repositoryRemote,
    readTextFile: (path) => fs.readFile(path, "utf-8"),
    askChoice: askOnTerminal,
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  };
}

export async function runTicketsCreateCommand(opts: TicketsCreateOptions): Promise<void> {
  trackCliEvent("cli_command_executed", { command: "tickets create" });
  process.exit(await runTicketsCreate(defaultDeps(opts), opts));
}

export function registerTicketsCreateCommand(tickets: Command, run: (opts: TicketsCreateOptions) => Promise<void> = runTicketsCreateCommand): void {
  tickets
    .command("create")
    .description("Create a ticket on the Flaio board")
    .requiredOption("-t, --title <title>", "Title")
    .option("-d, --description <text>", "Description (markdown)")
    .option("--description-file <path>", "Read the description from a file")
    .option("-p, --product <product>", "Product id or name (default: the product of this repository)")
    .option("-b, --board <board>", 'External board by name, key or id, or "none" for Flaio only (default: the product\'s default board)')
    .option("-w, --workspace <workspace>", 'Workspace id, name or "personal" (default: the current one)')
    .option("--json", "Output raw JSON and never ask")
    .action((opts: TicketsCreateOptions) => run(opts));
}
