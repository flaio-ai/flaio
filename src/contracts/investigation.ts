export type InvestigationConfidence = "low" | "medium" | "high";

export interface InvestigationCodeRef {
  repoFullName: string;
  commitSha: string;
}

export type InvestigationEvidenceInput =
  | { type: "sentry_event"; eventId: string }
  | { type: "code"; path: string; line: number };

export interface InvestigationFindingInput {
  cause: { status: "identified" | "unknown"; summary: string };
  confidence: InvestigationConfidence;
  impact: string;
  notChecked: string[];
  evidence: InvestigationEvidenceInput[];
}

export interface InvestigationFinding extends Omit<InvestigationFindingInput, "evidence"> {
  evidence: (InvestigationEvidenceInput & { url: string | null })[];
  confidenceCapped: boolean;
}

export interface InvestigationRecord {
  id: string;
  productId: string;
  sentryIssueId: string;
  issueUrl: string | null;
  status: "running" | "submitted" | "failed";
  finding: InvestigationFinding | null;
  deniedAttempts: number;
}

export interface InvestigationTarget {
  orgId: string;
  orgName: string;
  productId: string;
  productName: string;
  repos: string[];
}

export type InvestigationRequest =
  | { op: "targets" }
  | { op: "start"; orgId: string; productId: string; sentryIssueId: string; incidentId?: string; code?: InvestigationCodeRef }
  | { op: "incident" | "fail" | "get"; orgId: string; investigationId: string }
  | { op: "event"; orgId: string; investigationId: string; eventId: string }
  | { op: "finding"; orgId: string; investigationId: string; finding: InvestigationFindingInput; deniedAttempts: number };
