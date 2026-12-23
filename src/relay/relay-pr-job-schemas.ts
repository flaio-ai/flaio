import { z } from "zod";

// Pull requests (Wave 0). Mirrors PrJobSubject / PrFixInput in contracts/agent-loop.ts.
export const PrJobSubjectSchema = z.object({
  type: z.literal("pr"),
  owner: z.string(),
  repo: z.string(),
  number: z.number().int(),
  headSha: z.string(),
  headRef: z.string(),
  baseRef: z.string(),
  isFork: z.boolean(),
});

export const PrFixInputSchema = z.object({
  findingIds: z.array(z.string()),
  target: z.enum(["same_branch", "new_branch"]),
  newBranchName: z.string().optional(),
  maintainerCanModify: z.boolean().optional(),
  headRepository: z.string().max(200).optional(),
  pushPermission: z
    .object({
      repository: z.string().max(200),
      push: z.literal(true),
      checkedAt: z.number(),
    })
    .optional(),
});
