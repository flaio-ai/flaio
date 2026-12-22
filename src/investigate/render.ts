import { printable } from "../confined/printable.js";
import type { InvestigationRecord } from "../contracts/investigation.js";

export function renderInvestigation({ id, sentryIssueId, issueUrl, status, finding, deniedAttempts }: InvestigationRecord): string {
  if (!finding) return printable(`Investigation ${id} of issue ${sentryIssueId}: ${status}, no finding.`);
  const evidence = finding.evidence.map((item) => {
    const what = item.type === "code" ? `${item.path}:${item.line}` : `event ${item.eventId}`;
    return `  - ${what}${item.url ? `  ${item.url}` : ""}`;
  });
  return printable(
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
