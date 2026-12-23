// Creates tickets on the Flaio board and lists the products they can go to.

import type { z } from "zod";
import { TICKET_OUTCOME_UNKNOWN } from "../contracts/create-ticket-tool.js";
import { apiRequest } from "./ticket-client.js";
import type { ApiRequest } from "./workspace-client.js";
import {
  CreatedWorkItemSchema,
  ProductListSchema,
  RefusalSchema,
  type CreatedWorkItem,
  type NewWorkItem,
  type ProductEntry,
  type ProductList,
  type Refusal,
} from "./work-item-schemas.js";

export type { CreatedWorkItem, NewWorkItem, ProductEntry, ProductList, SyncTarget, SyncTargetRef } from "./work-item-schemas.js";

/** Short enough that looking up, listing, creating and repeating the create fit in the 30 seconds an MCP tool call gets. */
const REQUEST_TIMEOUT_MS = 8_000;
const REPEAT_TIMEOUT_MS = 5_000;

/** Refusals that say nothing about the ticket itself: not signed in, too slow, too many requests. */
const UNRELATED_REFUSAL_STATUSES: readonly number[] = [401, 408, 429];

/** The relay refused the request; this request created nothing. */
export class WorkItemApiError extends Error {
  readonly code: string | null;
  readonly products: readonly ProductEntry[];
  readonly targets: NonNullable<Refusal["targets"]>;
  /** The refusal settles whether the ticket exists; false when an earlier request for it may still have created it. */
  readonly isAboutTicket: boolean;

  constructor(message: string, refusal: Refusal = {}, status: number | null = null) {
    super(message);
    this.name = "WorkItemApiError";
    this.code = refusal.code ?? null;
    this.products = refusal.products ?? [];
    this.targets = refusal.targets ?? [];
    this.isAboutTicket = status === null || !UNRELATED_REFUSAL_STATUSES.includes(status);
  }
}

/** The ticket may or may not exist: no answer, a server error or an unreadable answer. */
export class TicketOutcomeUnknownError extends Error {
  constructor(problem: string, options?: ErrorOptions) {
    super(`${problem} ${TICKET_OUTCOME_UNKNOWN}`, options);
    this.name = "TicketOutcomeUnknownError";
  }
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const isSignInError = (err: unknown): boolean => /flaio login/.test(messageOf(err));

async function send(request: ApiRequest, path: string, options: RequestInit, unreachable: (err: unknown) => Error, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
  return request(path, { ...options, signal: AbortSignal.timeout(timeoutMs) }).catch((err: unknown) => {
    throw isSignInError(err) ? err : unreachable(err);
  });
}

const jsonOf = (res: Response): Promise<unknown> => res.json().catch(() => null);

function retryHint(res: Response): string {
  const seconds = Number(res.headers.get("Retry-After"));
  return res.status === 429 && seconds > 0 ? ` Try again in ${Math.ceil(seconds)} seconds.` : "";
}

async function refusalOf(res: Response, action: string): Promise<WorkItemApiError> {
  const parsed = RefusalSchema.safeParse(await jsonOf(res));
  const refusal = parsed.success ? parsed.data : {};
  if (res.status === 404 && !refusal.code) {
    return new WorkItemApiError("This Flaio relay cannot create tickets yet. Try again after it is updated.", refusal, res.status);
  }
  const reason = (refusal.error || res.statusText || `HTTP ${res.status}`).replace(/\.$/, "");
  return new WorkItemApiError(`Could not ${action}: ${reason}.${retryHint(res)}`, refusal, res.status);
}

function parseReply<S extends z.ZodType>(schema: S, body: unknown, problem: Error): z.output<S> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw problem;
  return parsed.data;
}

/** The products of a workspace the user can see, each with its writable boards, and which of them holds the repository. */
export async function listProductsForRepository(workspaceId: string, remoteUrl: string | null, request: ApiRequest = apiRequest): Promise<ProductList> {
  const path = `/api/products?${new URLSearchParams({ workspaceId, ...(remoteUrl === null ? {} : { remoteUrl }) }).toString()}`;
  const res = await send(request, path, {}, (err) =>
    new Error(`Could not reach the Flaio relay to list products: ${messageOf(err)}`, { cause: err }),
  );
  if (!res.ok) throw await refusalOf(res, "list products");
  return parseReply(ProductListSchema, await jsonOf(res), new Error("The server sent an invalid product list"));
}

/** The products of a workspace the user can see, each with its writable boards. */
export const listProducts = (workspaceId: string, request: ApiRequest = apiRequest): Promise<ProductEntry[]> =>
  listProductsForRepository(workspaceId, null, request).then(({ products }) => products);

type CreateAttempt = (timeoutMs: number) => Promise<Response>;

/** One create request. Rejects with TicketOutcomeUnknownError when it may have been carried out: a server error can follow the write. */
async function requestTicket(request: ApiRequest, options: RequestInit, timeoutMs: number): Promise<Response> {
  const noAnswer = (err: unknown): Error => new TicketOutcomeUnknownError(`No answer from the Flaio relay: ${messageOf(err)}.`, { cause: err });
  const res = await send(request, "/api/work-items", options, noAnswer, timeoutMs);
  if (res.status >= 500) throw new TicketOutcomeUnknownError(`The Flaio relay answered with an error (HTTP ${res.status}).`);
  if (!res.ok) throw await refusalOf(res, "create the ticket");
  return res;
}

const isSettledRefusal = (err: unknown): boolean => err instanceof WorkItemApiError && err.isAboutTicket;

/** The second request for a ticket the first may have created. Unless this one settles it, the outcome stays unknown. */
const repeatAttempt = (attempt: CreateAttempt): Promise<Response> =>
  attempt(REPEAT_TIMEOUT_MS).catch((err: unknown) => {
    if (err instanceof TicketOutcomeUnknownError || isSettledRefusal(err)) throw err;
    throw new TicketOutcomeUnknownError(messageOf(err), { cause: err });
  });

const withOneRepeat = (attempt: CreateAttempt): Promise<Response> =>
  attempt(REQUEST_TIMEOUT_MS).catch((err: unknown) => {
    if (err instanceof TicketOutcomeUnknownError) return repeatAttempt(attempt);
    throw err;
  });

/**
 * Creates one ticket. `idempotencyKey` stands for the ticket the person or
 * agent asked for: the relay answers a repeat with the same key with the
 * ticket the first request created, so the request is repeated once after no
 * answer or a server error. A relay without support for the key ignores it.
 */
export async function createWorkItem(item: NewWorkItem, idempotencyKey: string, request: ApiRequest = apiRequest): Promise<CreatedWorkItem> {
  const options = { method: "POST", headers: { "Idempotency-Key": idempotencyKey }, body: JSON.stringify(item) };
  const res = await withOneRepeat((timeoutMs) => requestTicket(request, options, timeoutMs));
  return parseReply(CreatedWorkItemSchema, await jsonOf(res), new TicketOutcomeUnknownError("The server sent an invalid answer."));
}
