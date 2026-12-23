// Contract of the create_ticket MCP tool. Registered in ./mcp-tools.ts,
// handled by src/work-items/create-ticket-tool.ts.

import { z } from "zod";

/** The limits POST /api/work-items enforces. */
export const NEW_TICKET_LIMITS = { title: 500, description: 20_000, criteria: 30, criterion: 500, reference: 512 } as const;

/** `board` value that keeps the ticket in Flaio only. */
export const NO_BOARD = "none";

/** What a caller is told when no answer, or a server error, came back, also after the one repeat: a relay without Idempotency-Key support could create a second ticket. */
export const TICKET_OUTCOME_UNKNOWN = "The ticket may have been created: check the board before you try again.";

/** What a caller is told when the request never left: calling again is safe. */
export const TICKET_NOT_SENT = "Nothing was sent, so no ticket was created.";

export const CreateTicketInput = z.object({
  title: z.string().trim().min(1).max(NEW_TICKET_LIMITS.title),
  description: z.string().trim().max(NEW_TICKET_LIMITS.description).optional(),
  /** One checkable statement each. */
  acceptanceCriteria: z.array(z.string().trim().min(1).max(NEW_TICKET_LIMITS.criterion)).max(NEW_TICKET_LIMITS.criteria).optional(),
  /** Product id. Default: the product of the session's ticket; without a ticket, that of the repository, else the only one. Required when the ticket has no product you can see and the workspace has several. */
  productId: z.string().trim().min(1).max(NEW_TICKET_LIMITS.reference).optional(),
  /** Name, key or id of a linked board of the product, or "none". Default: the product's default board. */
  board: z.string().trim().min(1).max(NEW_TICKET_LIMITS.reference).optional(),
});

export const CreateTicketOutput = z.object({
  id: z.string(),
  /** The ticket's short ID ("PAY-12"): names its branch and links a pull request with it in the title. Absent when the relay sent none. */
  key: z.string().optional(),
  /** The Flaio board the ticket is on. */
  url: z.string(),
  product: z.string().nullable(),
  /**
   * pending: goes to `board`. needs_board: created in Flaio, and a human
   * chooses one of `boards` there. none: the ticket stays in Flaio.
   */
  sync: z.enum(["pending", "needs_board", "none"]),
  board: z.string().nullable(),
  /** The boards to choose from; empty unless `sync` is needs_board. */
  boards: z.array(z.string()),
  message: z.string(),
});

export type CreateTicketToolInput = z.output<typeof CreateTicketInput>;
export type CreateTicketToolOutput = z.output<typeof CreateTicketOutput>;
