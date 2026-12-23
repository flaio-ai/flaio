// Shapes of GET /api/products and POST /api/work-items on the relay.

import { z } from "zod";
import { stripTerminalControlsToLine } from "../contracts/display-text.js";

const nameSchema = z.string().transform((name) => stripTerminalControlsToLine(name).trim());

const SyncTargetRefSchema = z.object({ attachmentId: z.string().min(1), resourceId: z.string().min(1) });

/** A tracker board (Jira project, Linear team, ClickUp list) new tickets of a product may go to. */
const SyncTargetSchema = SyncTargetRefSchema.extend({ provider: nameSchema, name: nameSchema });

const ProductSchema = z.object({
  id: z.string().min(1),
  name: nameSchema,
  syncTargets: z.array(SyncTargetSchema),
  defaultSyncTarget: SyncTargetRefSchema.nullable(),
});

const TrackerLinkSchema = z.object({
  provider: nameSchema,
  key: nameSchema.nullable(),
  url: z.string().regex(/^https:\/\/[\x21-\x7e]+$/).nullable(),
});

export const ProductListSchema = z.object({
  products: z.array(ProductSchema),
  /** The product holding the repository that was asked about; null when none does or the relay does not say. */
  repositoryProductId: z.string().min(1).nullable().default(null),
});

export const CreatedWorkItemSchema = z.object({
  item: z.object({
    id: nameSchema,
    /** The ticket's short ID ("PAY-12"); null while it waits for one, absent from an older relay. */
    key: nameSchema.nullable().optional().catch(undefined),
    workspaceId: z.string(),
    title: z.string(),
    column: nameSchema,
    assigneeUids: z.array(z.string()),
  }),
  product: z.object({ id: z.string(), name: nameSchema }).nullable(),
  url: z.string().regex(/^https?:\/\/[\x21-\x7e]+$/),
  sync: z.object({
    state: z.enum(["none", "needs_target", "pending"]),
    target: SyncTargetSchema.nullable(),
    targets: z.array(SyncTargetSchema),
    /** The tracker issue, from a relay that already knows it when it answers. */
    link: TrackerLinkSchema.nullable().optional().catch(undefined),
  }),
});

export const RefusalSchema = z.object({
  error: nameSchema.optional().catch(undefined),
  code: z.string().optional().catch(undefined),
  products: z.array(ProductSchema).optional().catch(undefined),
  targets: z.array(SyncTargetSchema).optional().catch(undefined),
});

export type SyncTargetRef = z.output<typeof SyncTargetRefSchema>;
export type SyncTarget = z.output<typeof SyncTargetSchema>;
export type ProductEntry = z.output<typeof ProductSchema>;
export type ProductList = z.output<typeof ProductListSchema>;
export type CreatedWorkItem = z.output<typeof CreatedWorkItemSchema>;
export type Refusal = z.output<typeof RefusalSchema>;

export interface NewWorkItem {
  workspaceId: string;
  title: string;
  description?: string;
  acceptanceCriteria?: readonly string[];
  productId?: string;
  /** Used to find the product when `productId` is absent. */
  remoteUrl?: string;
  /** Absent: no choice made. Null: Flaio only. */
  syncTarget?: SyncTargetRef | null;
  createdVia: "cli" | "mcp";
}
