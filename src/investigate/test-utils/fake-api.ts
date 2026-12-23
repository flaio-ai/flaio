import type { InvestigationRequest, InvestigationTarget } from "../../contracts/investigation.js";
import { InvestigationApiError, type InvestigationApi } from "../api.js";

export const EVENT_ID = "0123456789abcdef0123456789abcdef";

export const TARGET: InvestigationTarget = {
  orgId: "o1",
  orgName: "Acme",
  productId: "p1",
  productName: "Shop",
  repos: ["acme/shop"],
};

function recorded(request: Extract<InvestigationRequest, { op: "finding" }>) {
  if (request.finding.cause.summary.includes("://")) {
    throw new InvestigationApiError("invalid_finding", "cause.summary must not contain links");
  }
  const evidence = request.finding.evidence.map((item) => ({ ...item, url: null }));
  return {
    investigation: {
      id: "inv1",
      productId: "p1",
      sentryIssueId: "9001",
      issueUrl: null,
      status: "submitted",
      finding: { ...request.finding, evidence, confidenceCapped: false },
      deniedAttempts: request.deniedAttempts,
    },
  };
}

export function fakeApi(content: string, targets: InvestigationTarget[] = [TARGET]) {
  const requests: InvestigationRequest[] = [];
  const answer = (request: InvestigationRequest): unknown => {
    if (request.op === "targets") return { targets };
    if (request.op === "start") return { investigationId: "inv1", expiresAt: Date.now() + 60_000 };
    if (request.op === "incident" || request.op === "event") return { content, eventIds: [EVENT_ID] };
    return request.op === "finding" ? recorded(request) : {};
  };
  const api = (async (request: InvestigationRequest) => {
    requests.push(request);
    return answer(request);
  }) as InvestigationApi;
  return { api, requests };
}
