import { z } from "zod";

const ref = z.string().max(40);
const cites = z.array(ref).max(20);

const Proposal = z.strictObject({
  kind: z.enum(["brief", "item"]),
  reason: z.string().max(500),
  cites,
  section: z.enum(["purpose", "users", "goals", "nonGoals", "constraints", "decisions"]).optional(),
  text: z.string().max(4_000).optional(),
  title: z.string().max(200).optional(),
  description: z.string().max(4_000).optional(),
  acceptanceCriteria: z.array(z.string().max(500)).max(20).optional(),
});

export const ProductOutput = z.strictObject({
  status: z.enum(["answered", "not_known"]),
  answer: z.string().max(4_000),
  cites,
  needRefs: z.array(ref).max(10),
  proposals: z.array(Proposal).max(3),
});

export type ProductOutput = z.infer<typeof ProductOutput>;

export function productOutputJsonSchema(): Record<string, unknown> {
  const { $schema: _dialect, ...schema } = z.toJSONSchema(ProductOutput) as Record<string, unknown>;
  return schema;
}
