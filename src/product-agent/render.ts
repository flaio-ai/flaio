import type { ProductSource, RelayAskProductResultMsg } from "../contracts/product-agent.js";

const sourceLine = ({ ref, label, date, url }: ProductSource): string => `  [${ref}] ${label}, ${date}${url ? ` ${url}` : ""}`;

export function renderOwnAnswer({ status, answer, sources, proposals }: RelayAskProductResultMsg): string {
  const sourced = status === "answered" && sources.length > 0 ? ["Sources:", ...sources.map(sourceLine)] : [];
  const proposed = proposals > 0 ? [`${proposals} proposal(s) sent for review on the web.`] : [];
  return [answer, ...sourced, ...proposed].join("\n");
}
