import { z } from "zod";
import { PRODUCT_AGENT_NOTICE, PRODUCT_QUESTION_MAX, ProductSourceSchema } from "./product-agent.js";

export const ASK_PRODUCT_STATUSES = ["answered", "not_known", "not_available", "busy", "refused", "timed_out"] as const;

export type AskProductStatus = (typeof ASK_PRODUCT_STATUSES)[number];

export const AskProductInput = z.strictObject({ question: z.string().trim().min(1).max(PRODUCT_QUESTION_MAX) });

export const AskProductOutput = z.strictObject({
  kind: z.literal("untrusted_product_reference"),
  notice: z.literal(PRODUCT_AGENT_NOTICE),
  status: z.enum(ASK_PRODUCT_STATUSES),
  answer: z.string(),
  sources: z.array(ProductSourceSchema),
  answeredBy: z.string().nullable(),
});

export type AskProductResult = z.infer<typeof AskProductOutput>;
