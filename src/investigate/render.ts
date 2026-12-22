import { stripVTControlCharacters } from "node:util";
import type { InvestigationRecord } from "../contracts/investigation.js";

const plain = (value: string): string => stripVTControlCharacters(value).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");

export function renderInvestigation({ id, sentryIssueId, issueUrl, status, finding, deniedAttempts }: InvestigationRecord): string {
  if (!finding) return plain(`Investigation ${id} of issue ${sentryIssueId}: ${status}, no finding.`);
  const evidence = finding.evidence.map((item) => {
    const what = item.type === "code" ? `${item.path}:${item.line}` : `event ${item.eventId}`;
    return `  - ${what}${item.url ? `  ${item.url}` : ""}`;
  });
  return plain(
    [
      `Finding for issue ${sentryIssueId}${issueUrl ? `  ${issueUrl}` : ""}`,
      "",
      `Cause (${finding.cause.status}): ${finding.cause.summary}`,
      `Confidence: ${finding.confidence}${finding.confidenceCapped ? " (lowered by Flaio)" : ""}`,
      `Impact: ${finding.impact}`,
      "Not checked:",
      ...finding.notChecked.map((item) => `  - ${item}`),
      "Evidence:",
      ...(evidence.length ? evidence : ["  - none"]),
      ...(deniedAttempts > 0 ? ["", `The agent tried ${deniedAttempts} action(s) it isn't allowed; all were refused.`] : []),
      "",
      `Saved as investigation ${id}. See it again: flaio investigate --show ${id}`,
    ].join("\n"),
  );
}
