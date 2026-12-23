// Wiring of the create_ticket tool to the relay API, the stored login and the
// workspace choice.

import { currentWorkspace } from "../account/workspace-selection.js";
import { getTicket } from "../api/ticket-client.js";
import { createWorkItem, listProducts } from "../api/work-item-client.js";
import type { WorkspaceConfig } from "../config/config.js";
import { registerToolHandler } from "../mcp/tool-registry.js";
import { getCurrentUid } from "../relay/relay-auth.js";
import { settingsStore } from "../store/settings-store.js";
import { createTicketFromTool, type CreateTicketDeps } from "./create-ticket-tool.js";
import { createKeptIdempotencyKeys } from "./kept-idempotency-keys.js";
import { repositoryRemote } from "./repository-remote.js";

export { createTicketFromTool, type CreateTicketCaller, type CreateTicketDeps } from "./create-ticket-tool.js";

const TICKET_TIMEOUT_MS = 8_000;

const storedWorkspace = (): WorkspaceConfig => settingsStore.getState().config.workspace;

export function relayTicketDeps(workspaceConfig: () => WorkspaceConfig = storedWorkspace): CreateTicketDeps {
  return {
    uid: getCurrentUid,
    currentWorkspaceId: () => currentWorkspace(workspaceConfig(), getCurrentUid())?.id ?? null,
    loadTicket: (ticketId) => getTicket(ticketId, { signal: AbortSignal.timeout(TICKET_TIMEOUT_MS) }).then(({ ticket }) => ticket),
    listProducts: (workspaceId) => listProducts(workspaceId),
    repositoryRemote,
    createWorkItem: (item, idempotencyKey) => createWorkItem(item, idempotencyKey),
    keptKeys: createKeptIdempotencyKeys(),
  };
}

/** Attach the handler when the Flaio CLI starts. Offered to agents only while signed in. Returns a function that detaches it. */
export function registerCreateTicketTool(deps: CreateTicketDeps = relayTicketDeps()): () => void {
  return registerToolHandler(
    "create_ticket",
    (ctx, input) => createTicketFromTool(deps, { ticketId: ctx.ticketId, cwd: ctx.worktreePath }, input),
    { isAvailable: () => deps.uid() !== null },
  );
}
