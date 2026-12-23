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

/** Short enough that looking up, listing and creating fit in the 30 seconds an MCP tool call gets. */
const REQUEST_TIMEOUT_MS = 8_000;

/** The relay refused the request; nothing was created. */
export class WorkItemApiError extends Error {
  readonly code: string | null;
  readonly products: readonly ProductEntry[];
  readonly targets: NonNullable<Refusal["targets"]>;

  constructor(message: string, refusal: Refusal = {}) {
    super(message);
    this.name = "WorkItemApiError";
    this.code = refusal.code ?? null;
    this.products = refusal.products ?? [];
    this.targets = refusal.targets ?? [];
  }
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const isSignInError = (err: unknown): boolean => /flaio login/.test(messageOf(err));

async function send(request: ApiRequest, path: string, options: RequestInit, unreachable: (reason: string) => string): Promise<Response> {
  return request(path, { ...options, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }).catch((err: unknown) => {
    throw isSignInError(err) ? err : new Error(unreachable(messageOf(err)), { cause: err });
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
    return new WorkItemApiError("This Flaio relay cannot create tickets yet. Try again after it is updated.", refusal);
  }
  const reason = (refusal.error || res.statusText || `HTTP ${res.status}`).replace(/\.$/, "");
  return new WorkItemApiError(`Could not ${action}: ${reason}.${retryHint(res)}`, refusal);
}

function parseReply<S extends z.ZodType>(schema: S, body: unknown, problem: string): z.output<S> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new Error(problem);
  return parsed.data;
}

/** The products of a workspace the user can see, each with its writable boards, and which of them holds the repository. */
export async function listProductsForRepository(workspaceId: string, remoteUrl: string | null, request: ApiRequest = apiRequest): Promise<ProductList> {
  const path = `/api/products?${new URLSearchParams({ workspaceId, ...(remoteUrl === null ? {} : { remoteUrl }) }).toString()}`;
  const res = await send(request, path, {}, (reason) => `Could not reach the Flaio relay to list products: ${reason}`);
  if (!res.ok) throw await refusalOf(res, "list products");
  return parseReply(ProductListSchema, await jsonOf(res), "The server sent an invalid product list");
}

/** The products of a workspace the user can see, each with its writable boards. */
export const listProducts = (workspaceId: string, request: ApiRequest = apiRequest): Promise<ProductEntry[]> =>
  listProductsForRepository(workspaceId, null, request).then(({ products }) => products);

/** Creates one ticket. Never retried: a repeated request would create a second ticket. A server error can follow the write, so it is no refusal. */
export async function createWorkItem(item: NewWorkItem, request: ApiRequest = apiRequest): Promise<CreatedWorkItem> {
  const res = await send(
    request,
    "/api/work-items",
    { method: "POST", body: JSON.stringify(item) },
    (reason) => `No answer from the Flaio relay: ${reason}. ${TICKET_OUTCOME_UNKNOWN}`,
  );
  if (res.status >= 500) throw new Error(`The Flaio relay answered with an error (HTTP ${res.status}). ${TICKET_OUTCOME_UNKNOWN}`);
  if (!res.ok) throw await refusalOf(res, "create the ticket");
  return parseReply(CreatedWorkItemSchema, await jsonOf(res), `The server sent an invalid answer. ${TICKET_OUTCOME_UNKNOWN}`);
}
