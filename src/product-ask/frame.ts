import { printable } from "../confined/printable.js";
import type { AskProductResult, AskProductStatus } from "../contracts/ask-product.js";
import { PRODUCT_AGENT_NOTICE, type ProductSource, type RelayAskProductResultMsg } from "../contracts/product-agent.js";

export const CARRY_ON = "Carry on without it and don't ask again for this.";

const inert = (value: string): string => printable(value).replace(/</g, "‹").replace(/>/g, "›");

const httpsOnly = (url: string | null): string | null => (url && /^https:\/\/[^\s<>"]+$/.test(url) ? url : null);

const source = ({ ref, label, date, url }: ProductSource): ProductSource => ({
  ref: inert(ref),
  label: inert(label),
  date: inert(date),
  url: httpsOnly(url),
});

const result = (
  status: AskProductStatus,
  answer: string,
  sources: readonly ProductSource[] = [],
  answeredBy: string | null = null,
): AskProductResult => ({
  kind: "untrusted_product_reference",
  notice: PRODUCT_AGENT_NOTICE,
  status,
  answer,
  sources: sources.map(source),
  answeredBy: answeredBy === null ? null : inert(answeredBy),
});

const UNANSWERED: Record<Exclude<AskProductStatus, "answered">, string> = {
  not_known: "Not known from this product's material.",
  not_available: `The product agent is not available. ${CARRY_ON}`,
  busy: `The product agent is busy. ${CARRY_ON}`,
  refused: `The product agent can't take this question. ${CARRY_ON}`,
  timed_out: `The product agent didn't answer in time. ${CARRY_ON}`,
};

export const unanswered = (status: Exclude<AskProductStatus, "answered">, text: string = UNANSWERED[status]): AskProductResult =>
  result(status, text);

export function framed({ status, answer, sources, answeredBy }: RelayAskProductResultMsg): AskProductResult {
  if (status === "answered" && sources.length > 0) return result(status, inert(answer), sources, answeredBy);
  if (status === "answered" || status === "not_known") return unanswered("not_known");
  return status === "refused" ? unanswered(status, `${inert(answer)} ${CARRY_ON}`) : unanswered(status);
}
