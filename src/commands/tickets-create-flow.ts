// `flaio tickets create`: choose the product and board (asking only when a
// person is there to answer), create the ticket, print it. Returns the exit code.

import { currentWorkspace, resolveWorkspace, type WorkspaceEntry } from "../account/workspace-selection.js";
import { WorkItemApiError, type CreatedWorkItem, type NewWorkItem, type ProductEntry } from "../api/work-item-client.js";
import type { WorkspaceConfig } from "../config/config.js";
import {
  boardLabel,
  destinationForBoard,
  findProduct,
  isNoBoard,
  needsBoardChoice,
  refOf,
  type TicketDestination,
} from "../work-items/destination.js";
import { boardsOfRepository, productWithBoards } from "../work-items/repository-boards.js";
import { createdText, failureText, productLine } from "./tickets-create-output.js";

export interface TicketsCreateOptions {
  title: string;
  description?: string;
  descriptionFile?: string;
  product?: string;
  board?: string;
  workspace?: string;
  json?: boolean;
}

export interface TicketsCreateDeps {
  uid: string | null;
  config: WorkspaceConfig;
  cwd: string;
  /** Someone can answer a question on this terminal. */
  isInteractive: boolean;
  fetchWorkspaces: () => Promise<WorkspaceEntry[]>;
  listProducts: (workspaceId: string) => Promise<ProductEntry[]>;
  createWorkItem: (item: NewWorkItem) => Promise<CreatedWorkItem>;
  repositoryRemote: (cwd: string) => Promise<string | null>;
  readTextFile: (path: string) => Promise<string>;
  /** Index of the chosen label; null when cancelled. */
  askChoice: (question: string, labels: readonly string[]) => Promise<number | null>;
  out: (text: string) => void;
  err: (text: string) => void;
}

const NOT_SIGNED_IN = "Not logged in. Run `flaio login` first.";
const FLAIO_ONLY_LABEL = "Flaio only, don't sync";

interface Choice {
  destination: TicketDestination;
  /** The product line was printed above the board question. */
  isProductPrinted?: boolean;
  /** Several products, none named: the repository settled it. */
  isProductFromRepository?: boolean;
}

class CancelledError extends Error {
  constructor() {
    super("Cancelled. No ticket was created.");
    this.name = "CancelledError";
  }
}

async function workspaceIdOf(deps: TicketsCreateDeps, query: string | undefined): Promise<string> {
  const current = currentWorkspace(deps.config, deps.uid);
  if (!current) throw new Error(NOT_SIGNED_IN);
  if (query === undefined) return current.id;
  const resolved = resolveWorkspace(query, await deps.fetchWorkspaces());
  if (!resolved.ok) throw new Error(resolved.error);
  return resolved.workspace.id;
}

async function descriptionOf(deps: TicketsCreateDeps, { description, descriptionFile }: TicketsCreateOptions): Promise<string | undefined> {
  if (descriptionFile === undefined) return description;
  if (description !== undefined) throw new Error("Use --description or --description-file, not both.");
  return deps.readTextFile(descriptionFile).catch((err: Error) => {
    throw new Error(`Could not read ${descriptionFile}: ${err.message}`, { cause: err });
  });
}

async function choose<T>(deps: TicketsCreateDeps, question: string, choices: ReadonlyArray<{ label: string; value: T }>): Promise<T> {
  const index = await deps.askChoice(question, choices.map(({ label }) => label));
  const chosen = index === null ? undefined : choices[index];
  if (!chosen) throw new CancelledError();
  return chosen.value;
}

const askProduct = (deps: TicketsCreateDeps, products: readonly ProductEntry[]): Promise<ProductEntry> =>
  choose(deps, "Product for this ticket", products.map((product) => ({ label: product.name, value: product })));

/** The product's destination, asking for a board when it has several and no default. */
async function choiceIn(deps: TicketsCreateDeps, product: ProductEntry, isProductFromRepository = false): Promise<Choice> {
  if (!deps.isInteractive || !needsBoardChoice(product)) return { destination: { productId: product.id }, isProductFromRepository };
  deps.out(`${productLine(product.name, isProductFromRepository)}\n`);
  const syncTarget = await choose(deps, "Board for this ticket", [
    ...product.syncTargets.map((target) => ({ label: boardLabel(target), value: refOf(target) })),
    { label: FLAIO_ONLY_LABEL, value: null },
  ]);
  return { destination: { productId: product.id, syncTarget }, isProductPrinted: true };
}

const BY_REPOSITORY: Choice = { destination: {}, isProductFromRepository: true };

/** The repository's product, asking for its board when it needs one; asks for the product when the repository settles none. */
async function choiceInRepository(deps: TicketsCreateDeps, ticket: NewWorkItem, products: readonly ProductEntry[]): Promise<Choice> {
  const remoteUrl = await deps.repositoryRemote(deps.cwd);
  if (remoteUrl === null) return choiceIn(deps, await askProduct(deps, products));
  return boardsOfRepository(deps.createWorkItem, { ...ticket, remoteUrl }).then(
    (boards) => {
      const product = productWithBoards(products, boards);
      return product ? choiceIn(deps, product, true) : BY_REPOSITORY;
    },
    (err: unknown) => choiceAfter(deps, err, BY_REPOSITORY),
  );
}

/** No product or board flag: the repository settles the product, and a board is asked for when that product needs one. */
async function unnamedChoice(deps: TicketsCreateDeps, ticket: NewWorkItem): Promise<Choice> {
  if (!deps.isInteractive) return { destination: {} };
  const products = await deps.listProducts(ticket.workspaceId);
  const [first, ...others] = products;
  if (first && others.length === 0) return choiceIn(deps, first);
  return products.some(needsBoardChoice) ? choiceInRepository(deps, ticket, products) : BY_REPOSITORY;
}

async function choiceOf(deps: TicketsCreateDeps, ticket: NewWorkItem, { product, board }: TicketsCreateOptions): Promise<Choice> {
  if (product === undefined && board === undefined) return unnamedChoice(deps, ticket);
  if (product === undefined && board !== undefined && isNoBoard(board)) return { destination: { syncTarget: null } };
  const products = await deps.listProducts(ticket.workspaceId);
  const named = product === undefined ? undefined : findProduct(products, product);
  if (board !== undefined && !isNoBoard(board)) return { destination: destinationForBoard(products, board, named?.id) };
  if (!named) return { destination: {} };
  return board === undefined ? choiceIn(deps, named) : { destination: { productId: named.id, syncTarget: null } };
}

/** Asks for the product when the server could not tell which one; every other refusal is passed on. */
async function choiceAfter(deps: TicketsCreateDeps, err: unknown, { destination }: Choice): Promise<Choice> {
  const canAsk = deps.isInteractive && err instanceof WorkItemApiError && err.code === "product_required" && err.products.length > 0;
  if (!canAsk) throw err;
  const product = await askProduct(deps, err.products);
  return destination.syncTarget === null ? { destination: { productId: product.id, syncTarget: null } } : choiceIn(deps, product);
}

interface Creation {
  created: CreatedWorkItem;
  choice: Choice;
}

async function createTicket(deps: TicketsCreateDeps, opts: TicketsCreateOptions): Promise<Creation> {
  const title = opts.title.trim();
  if (title === "") throw new Error("The title is empty. Pass one with --title.");
  const workspaceId = await workspaceIdOf(deps, opts.workspace);
  const description = await descriptionOf(deps, opts);
  const ticket: NewWorkItem = { workspaceId, title, ...(description ? { description } : {}), createdVia: "cli" };
  const choice = await choiceOf(deps, ticket, opts);
  const remoteUrl = choice.destination.productId === undefined ? await deps.repositoryRemote(deps.cwd) : null;
  const createIn = (chosen: Choice, remote: string | null): Promise<Creation> =>
    deps.createWorkItem({ ...ticket, ...chosen.destination, ...(remote ? { remoteUrl: remote } : {}) }).then((created) => ({ created, choice: chosen }));
  return createIn(choice, remoteUrl).catch(async (err: unknown) => createIn(await choiceAfter(deps, err, choice), null));
}

function printCreation(deps: TicketsCreateDeps, { created, choice }: Creation, json: boolean): void {
  if (json) return deps.out(`${JSON.stringify(created, null, 2)}\n`);
  const product = created.product && !choice.isProductPrinted ? `${productLine(created.product.name, choice.isProductFromRepository === true)}\n` : "";
  deps.out(product + createdText(created, { flaioOnly: choice.destination.syncTarget === null }));
}

export function runTicketsCreate(deps: TicketsCreateDeps, opts: TicketsCreateOptions): Promise<number> {
  return createTicket(deps, opts)
    .then((creation) => {
      printCreation(deps, creation, opts.json === true);
      return 0;
    })
    .catch((err: unknown) => {
      deps.err(failureText(err));
      return 1;
    });
}
