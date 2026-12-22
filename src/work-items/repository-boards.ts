// Which boards the product of a repository has, asked before a ticket is
// created. The relay alone knows which product holds a repository, and it
// answers a board it does not know with the boards of that product, creating
// nothing.

import { WorkItemApiError, type CreatedWorkItem, type NewWorkItem, type ProductEntry, type SyncTarget, type SyncTargetRef } from "../api/work-item-client.js";
import { TICKET_OUTCOME_UNKNOWN } from "../contracts/create-ticket-tool.js";

/** No board has this reference, so a ticket sent with it is always refused. */
export const UNCHOSEN_BOARD: SyncTargetRef = { attachmentId: "flaio-cli-unchosen", resourceId: "flaio-cli-unchosen" };

export type RepositoryTicket = NewWorkItem & { remoteUrl: string };

function targetsOfRefusal(err: unknown): readonly SyncTarget[] {
  if (err instanceof WorkItemApiError && err.code === "invalid_sync_target") return err.targets;
  throw err;
}

/** The writable boards of the repository's product. Rejects with the relay's refusal when it settles no product. */
export function boardsOfRepository(
  createWorkItem: (item: NewWorkItem) => Promise<CreatedWorkItem>,
  ticket: RepositoryTicket,
): Promise<readonly SyncTarget[]> {
  return createWorkItem({ ...ticket, syncTarget: UNCHOSEN_BOARD }).then(({ url }) => {
    throw new Error(`The Flaio relay did not check the board. ${TICKET_OUTCOME_UNKNOWN} ${url}`);
  }, targetsOfRefusal);
}

/** The product one of these boards belongs to. */
export const productWithBoards = (products: readonly ProductEntry[], boards: readonly SyncTarget[]): ProductEntry | undefined =>
  products.find(({ syncTargets }) =>
    syncTargets.some((target) => boards.some(({ attachmentId, resourceId }) => target.attachmentId === attachmentId && target.resourceId === resourceId)),
  );
