// Which product and tracker board a new ticket goes to: names for people, and
// finding the one a flag or a tool input names. Pure.

import type { ProductEntry, SyncTarget, SyncTargetRef } from "../api/work-item-client.js";
import { NO_BOARD } from "../contracts/create-ticket-tool.js";

export interface TicketDestination {
  productId?: string;
  /** Absent: the product's default. Null: Flaio only. */
  syncTarget?: SyncTargetRef | null;
}

/** The product or board named by the caller does not exist, or several match. */
export class DestinationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DestinationError";
  }
}

const PROVIDER_LABELS: Readonly<Record<string, string>> = { jira: "Jira", linear: "Linear", clickup: "ClickUp" };

export const providerLabel = (provider: string): string => PROVIDER_LABELS[provider] ?? provider;

export const boardLabel = (target: Pick<SyncTarget, "provider" | "name">): string => `${providerLabel(target.provider)} · ${target.name}`;

export const refOf = ({ attachmentId, resourceId }: SyncTargetRef): SyncTargetRef => ({ attachmentId, resourceId });

export const bulletList = (lines: readonly string[]): string => lines.map((line) => `  ${line}`).join("\n");

export const productLabel = ({ id, name }: Pick<ProductEntry, "id" | "name">): string => `${name} (${id})`;

interface Board {
  product: ProductEntry;
  target: SyncTarget;
}

const boardsOf = (products: readonly ProductEntry[]): Board[] =>
  products.flatMap((product) => product.syncTargets.map((target) => ({ product, target })));

const describeBoard = ({ product, target }: Board): string => `${boardLabel(target)} (${product.name}, id ${target.resourceId})`;

const sameText = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

const firstWord = (name: string): string => name.split(/\s/)[0] ?? "";

const BOARD_MATCHERS: ReadonlyArray<(target: SyncTarget, query: string) => boolean> = [
  (target, query) => target.resourceId === query,
  (target, query) => sameText(target.name, query) || sameText(boardLabel(target), query),
  (target, query) => sameText(firstWord(target.name), query),
];

/** The matches of the most specific matcher that has any. */
function matchingBoards(boards: readonly Board[], query: string): Board[] {
  return BOARD_MATCHERS.map((matches) => boards.filter(({ target }) => matches(target, query))).find((found) => found.length > 0) ?? [];
}

export function findProduct(products: readonly ProductEntry[], query: string): ProductEntry {
  const byId = products.find(({ id }) => id === query);
  if (byId) return byId;
  const [first, ...others] = products.filter(({ name }) => sameText(name, query));
  if (first && others.length === 0) return first;
  if (first) throw new DestinationError(`"${query}" matches several products. Use an id:\n${bulletList([first, ...others].map(productLabel))}`);
  const known = products.length > 0 ? `Your products:\n${bulletList(products.map(productLabel))}` : "You have no products in this workspace.";
  throw new DestinationError(`Unknown product "${query}". ${known}`);
}

function findBoard(products: readonly ProductEntry[], query: string): Board {
  const boards = boardsOf(products);
  const [first, ...others] = matchingBoards(boards, query);
  if (first && others.length === 0) return first;
  if (first) {
    throw new DestinationError(`"${query}" matches several boards. Name the product, or use an id:\n${bulletList([first, ...others].map(describeBoard))}`);
  }
  const known = boards.length > 0 ? `Boards to choose from:\n${bulletList(boards.map(describeBoard))}` : "There is no writable board here.";
  throw new DestinationError(`Unknown board "${query}". ${known}`);
}

/** The destination a board name gives; the board also settles the product when none is named. */
export function destinationForBoard(products: readonly ProductEntry[], query: string, productId?: string): TicketDestination {
  const candidates = productId === undefined ? products : products.filter(({ id }) => id === productId);
  const { product, target } = findBoard(candidates, query);
  return { productId: product.id, syncTarget: refOf(target) };
}

export const isNoBoard = (query: string): boolean => sameText(query, NO_BOARD);

/** True when the product has several boards and no default: somebody has to choose. */
export const needsBoardChoice = ({ syncTargets, defaultSyncTarget }: ProductEntry): boolean => syncTargets.length > 1 && defaultSyncTarget === null;
