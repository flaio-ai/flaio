import type { InvestigationTarget } from "../contracts/investigation.js";
import { InvestigationApiError } from "./api.js";

export const matchesProduct = (target: InvestigationTarget, wanted: string): boolean =>
  target.productId === wanted || target.productName.toLowerCase() === wanted.toLowerCase();

const listed = (targets: readonly InvestigationTarget[]): string =>
  targets.map((t) => `  ${t.productId}  ${t.productName} (${t.orgName})`).join("\n");

export function selectTarget(
  targets: readonly InvestigationTarget[],
  wanted: string | undefined,
  repoFullName: string | null,
): InvestigationTarget {
  if (targets.length === 0) {
    throw new InvestigationApiError(
      "not_available",
      "No product is open to investigations for you. It needs the pilot switched on, Sentry attached to the product and contributor access.",
    );
  }
  const byRepo = targets.filter((t) => t.repos.some((repo) => repo.toLowerCase() === repoFullName?.toLowerCase()));
  const candidates = wanted ? targets.filter((t) => matchesProduct(t, wanted)) : byRepo.length > 0 ? byRepo : targets;
  const [only, ...others] = candidates;
  if (only && others.length === 0) return only;
  throw new InvestigationApiError("choose_product", `Choose a product with --product <id>:\n${listed(only ? candidates : targets)}`);
}
