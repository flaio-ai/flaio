// What `flaio tickets create` prints. Pure.

import { WorkItemApiError, type CreatedWorkItem } from "../api/work-item-client.js";
import { boardLabel, bulletList, productLabel, providerLabel } from "../work-items/destination.js";

const COLUMN_LABELS: Readonly<Record<string, string>> = { backlog: "Todo" };

export const productLine = (name: string, fromRepository: boolean): string => `Product: ${name}${fromRepository ? " (from this repository)" : ""}`;

function trackerLines({ sync }: CreatedWorkItem, flaioOnly: boolean): string[] {
  if (sync.link) return [[`${providerLabel(sync.link.provider)}:`, sync.link.key, sync.link.url && ` ${sync.link.url}`].filter(Boolean).join(" ")];
  if (sync.state === "pending" && sync.target) return [`Syncs to: ${boardLabel(sync.target)}`];
  if (sync.state === "needs_target") {
    return ["Needs a board: open the ticket in Flaio and choose where it syncs.", bulletList(sync.targets.map(boardLabel))];
  }
  return flaioOnly ? ["Not synced: Flaio only"] : [];
}

export function createdText(created: CreatedWorkItem, { flaioOnly }: { flaioOnly: boolean }): string {
  const { item, url } = created;
  const name = item.key ? `${item.key} (${item.id})` : item.id;
  const lines = [`Created ${name} in ${COLUMN_LABELS[item.column] ?? item.column}`, ...trackerLines(created, flaioOnly), `Board: ${url}`];
  return `${lines.join("\n")}\n`;
}

/** The error, with the products or boards the user can name instead. */
export function failureText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (!(err instanceof WorkItemApiError)) return `${message}\n`;
  if (err.code === "product_required") {
    return err.products.length === 0
      ? "The ticket was not created: you have no products in this workspace.\n"
      : `${message}\nPass one with --product:\n${bulletList(err.products.map(productLabel))}\n`;
  }
  if (err.targets.length > 0) return `${message}\nPass one with --board:\n${bulletList(err.targets.map(boardLabel))}\n`;
  return `${message}\n`;
}
