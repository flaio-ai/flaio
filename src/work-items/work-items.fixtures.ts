import type { CreatedWorkItem, ProductEntry, SyncTarget } from "../api/work-item-client.js";

export const PAY: SyncTarget = { attachmentId: "a1", resourceId: "10001", provider: "jira", name: "PAY Payments" };
export const PLAT: SyncTarget = { attachmentId: "a1", resourceId: "10002", provider: "jira", name: "PLAT Platform" };
export const DOCS: SyncTarget = { attachmentId: "a2", resourceId: "team1", provider: "linear", name: "Docs team" };

/** Two boards, no default. */
export const billing: ProductEntry = { id: "p1", name: "Billing", syncTargets: [PAY, PLAT], defaultSyncTarget: null };
/** One board. */
export const docs: ProductEntry = { id: "p2", name: "Docs", syncTargets: [DOCS], defaultSyncTarget: null };

export const created = (sync: Partial<CreatedWorkItem["sync"]> = {}, product: CreatedWorkItem["product"] = { id: "p1", name: "Billing" }): CreatedWorkItem => ({
  item: { id: "local_1", workspaceId: "acme", title: "Retry", column: "backlog", assigneeUids: [] },
  product,
  url: "https://flaio.ai/w/acme/board",
  sync: { state: "none", target: null, targets: [], ...sync },
});
