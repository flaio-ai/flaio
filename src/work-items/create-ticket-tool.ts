// The create_ticket MCP tool, for the Flaio CLI's own sessions and, through
// the daemon, for sessions Flaio did not start.

import { randomUUID } from "node:crypto";
import { WorkItemApiError, type CreatedWorkItem, type NewWorkItem, type ProductEntry } from "../api/work-item-client.js";
import type { CreateTicketToolInput, CreateTicketToolOutput } from "../contracts/create-ticket-tool.js";
import { resolveWorkspaceId } from "../contracts/workspace.js";
import { boardLabel, bulletList, destinationForBoard, isNoBoard, productLabel, type TicketDestination } from "./destination.js";
import type { KeptIdempotencyKeys } from "./kept-idempotency-keys.js";

export interface CreateTicketCaller {
  /** Ticket the session works on; null when it has none. */
  ticketId: string | null;
  /** Directory whose repository the ticket is about. */
  cwd: string;
}

export interface CreateTicketDeps {
  /** uid of the signed-in account; null when signed out. */
  uid(): string | null;
  /** Workspace chosen on this machine; null when signed out. */
  currentWorkspaceId(): string | null;
  /** The ticket document. */
  loadTicket(ticketId: string): Promise<Readonly<Record<string, unknown>>>;
  listProducts(workspaceId: string): Promise<ProductEntry[]>;
  repositoryRemote(cwd: string): Promise<string | null>;
  createWorkItem(item: NewWorkItem, idempotencyKey: string): Promise<CreatedWorkItem>;
  /** Keys of calls whose outcome their caller does not know. */
  keptKeys: KeptIdempotencyKeys;
}

/** An MCP caller gives up after 30 seconds; an answer later than this may not have reached it. */
const ANSWER_SEEN_WITHIN_MS = 25_000;

const NOT_SIGNED_IN = "Not logged in. Run `flaio login` first.";

interface TicketScope {
  workspaceId: string;
  productId?: string;
  /** The session's ticket belongs to a board item, and the relay named no product for it: it has none, or could not be told. */
  isProductUnknown?: boolean;
}

const textOrNull = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

function scopeOfTicket(ticket: Readonly<Record<string, unknown>>, uid: string): TicketScope {
  const productId = textOrNull(ticket.productId);
  return {
    workspaceId: resolveWorkspaceId({ workspaceId: ticket.workspaceId, orgId: textOrNull(ticket.orgId), uid }),
    ...(productId ? { productId } : {}),
    isProductUnknown: productId === null && textOrNull(ticket.workItemId) !== null,
  };
}

async function loadSessionTicket(deps: CreateTicketDeps, ticketId: string): Promise<Readonly<Record<string, unknown>>> {
  return deps.loadTicket(ticketId).catch((err: unknown) => {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`The ticket was not created: this session's own ticket could not be read (${reason}).`, { cause: err });
  });
}

/** A ticket's session files in the ticket's workspace, never in the one that happens to be selected here. */
async function scopeOf(deps: CreateTicketDeps, { ticketId }: CreateTicketCaller): Promise<TicketScope> {
  const uid = deps.uid();
  const workspaceId = deps.currentWorkspaceId();
  if (!uid || !workspaceId) throw new Error(NOT_SIGNED_IN);
  return ticketId === null ? { workspaceId } : scopeOfTicket(await loadSessionTicket(deps, ticketId), uid);
}

const chooseProductError = (products: readonly ProductEntry[], reason = ""): Error =>
  new Error(`The ticket was not created: ${reason}call create_ticket again with the productId it belongs to.\n${bulletList(products.map(productLabel))}`);

/** The only product of the workspace. With several, the caller has to name one: the repository may belong to another product than the ticket. */
async function productOfUnknownTicket(deps: CreateTicketDeps, workspaceId: string): Promise<string | undefined> {
  const products = await deps.listProducts(workspaceId);
  if (products.length > 1) throw chooseProductError(products, "Flaio could not tell the product of this session's ticket, so ");
  return products[0]?.id;
}

async function destinationOf(deps: CreateTicketDeps, scope: TicketScope, input: CreateTicketToolInput): Promise<TicketDestination> {
  const named = input.productId ?? scope.productId;
  if (input.board !== undefined && !isNoBoard(input.board)) return destinationForBoard(await deps.listProducts(scope.workspaceId), input.board, named);
  const productId = named === undefined && scope.isProductUnknown ? await productOfUnknownTicket(deps, scope.workspaceId) : named;
  return { ...(productId === undefined ? {} : { productId }), ...(input.board === undefined ? {} : { syncTarget: null }) };
}

const SYNC_OUTPUT = { none: "none", pending: "pending", needs_target: "needs_board" } as const;

const SYNC_MESSAGES = {
  none: "Ticket created. It stays in Flaio and is not sent to an external board.",
  pending: "Ticket created. It goes to the external board named in `board`.",
  needs_target:
    "Ticket created in Flaio, but the product has several external boards and no default. Do not create it again: ask the user to open the ticket on the Flaio board and choose one of `boards`.",
} as const;

function toolOutput({ item, product, url, sync }: CreatedWorkItem): CreateTicketToolOutput {
  return {
    id: item.id,
    ...(item.key ? { key: item.key } : {}),
    url,
    product: product?.name ?? null,
    sync: SYNC_OUTPUT[sync.state],
    board: sync.target ? boardLabel(sync.target) : null,
    boards: sync.state === "needs_target" ? sync.targets.map(boardLabel) : [],
    message: SYNC_MESSAGES[sync.state],
  };
}

function withChoices(err: unknown): unknown {
  if (!(err instanceof WorkItemApiError) || err.code !== "product_required") return err;
  if (err.products.length === 0) return new Error("The ticket was not created: you have no products in this workspace.");
  return chooseProductError(err.products);
}

const isSettledRefusal = (err: unknown): boolean => err instanceof WorkItemApiError && err.isAboutTicket;

/**
 * One key per ticket asked for. It is kept from before the request until the
 * caller knows the outcome, so a call repeated after no answer, a late answer
 * or an unknown outcome sends the key of the first.
 */
async function createOnce({ createWorkItem, keptKeys }: CreateTicketDeps, item: NewWorkItem, calledAt: number): Promise<CreatedWorkItem> {
  const ticket = JSON.stringify(item);
  const key = keptKeys.keyFor(ticket) ?? randomUUID();
  keptKeys.keep(ticket, key);
  return createWorkItem(item, key)
    .then((created) => {
      if (Date.now() - calledAt < ANSWER_SEEN_WITHIN_MS) keptKeys.drop(ticket);
      return created;
    })
    .catch((err: unknown) => {
      if (isSettledRefusal(err)) keptKeys.drop(ticket);
      throw withChoices(err);
    });
}

export async function createTicketFromTool(
  deps: CreateTicketDeps,
  caller: CreateTicketCaller,
  input: CreateTicketToolInput,
): Promise<CreateTicketToolOutput> {
  const calledAt = Date.now();
  const scope = await scopeOf(deps, caller);
  const destination = await destinationOf(deps, scope, input);
  const remoteUrl = destination.productId === undefined ? await deps.repositoryRemote(caller.cwd) : null;
  const item: NewWorkItem = {
    workspaceId: scope.workspaceId,
    title: input.title,
    ...(input.description ? { description: input.description } : {}),
    ...(input.acceptanceCriteria?.length ? { acceptanceCriteria: input.acceptanceCriteria } : {}),
    ...destination,
    ...(remoteUrl ? { remoteUrl } : {}),
    createdVia: "mcp",
  };
  return toolOutput(await createOnce(deps, item, calledAt));
}
