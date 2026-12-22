import {
  confinementPreflight,
  printable,
  runConfined,
  type ConfinedDeps,
  type ConfinedResult,
} from "../confined/index.js";
import type { InvestigationRecord, InvestigationTarget } from "../contracts/investigation.js";
import { callInvestigations, InvestigationApiError, type InvestigationApi } from "./api.js";
import { openSnapshot, repositoryAt, type Repository } from "./code.js";
import { INVESTIGATION_PROMPT, INVESTIGATION_SYSTEM_PROMPT } from "./prompt.js";
import { createSubmissionStore } from "./submission.js";
import { matchesProduct, selectTarget } from "./target.js";
import { investigationTools } from "./tools.js";

export interface InvestigateOptions {
  issueId: string;
  product?: string;
  incidentId?: string;
  model?: string;
  useCode: boolean;
  cwd: string;
  signal?: AbortSignal;
}

export interface InvestigateDeps {
  api: InvestigationApi;
  confined?: Partial<ConfinedDeps>;
  say: (line: string) => void;
}

export interface Investigated {
  target: InvestigationTarget;
  record: InvestigationRecord | null;
  problem: string | null;
  result: ConfinedResult;
}

const defaultDeps: InvestigateDeps = { api: callInvestigations, say: (line) => process.stderr.write(`${line}\n`) };

const FAIL_REPORT_MS = 5_000;

const reportFailure = (api: InvestigationApi, orgId: string, investigationId: string): Promise<unknown> =>
  Promise.race([
    api({ op: "fail", orgId, investigationId }).catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, FAIL_REPORT_MS).unref()),
  ]);

const problemOf = (result: ConfinedResult, noted: string | null): string => {
  if (result.status === "refused") return result.reason;
  if (noted) return noted;
  return result.status === "failed" ? `${result.detail} (${result.reason}).` : "The agent ended without a finding.";
};

const codeFor = (repository: Repository | null, target: InvestigationTarget): Repository | null =>
  repository && target.repos.some((repo) => repo.toLowerCase() === repository.repoFullName.toLowerCase())
    ? repository
    : null;

export async function investigate(options: InvestigateOptions, overrides: Partial<InvestigateDeps> = {}): Promise<Investigated> {
  const { api, confined, say } = { ...defaultDeps, ...overrides };
  const tell = (line: string): void => say(printable(line));
  const unconfinable = await confinementPreflight(confined);
  if (unconfinable) throw new InvestigationApiError("refused", unconfinable);
  const repository = options.useCode ? await repositoryAt(options.cwd) : null;
  const { targets } = await api<{ targets: InvestigationTarget[] }>({ op: "targets" });
  const target = selectTarget(targets, options.product, repository?.repoFullName ?? null);
  const usable = codeFor(repository, target);
  if (options.useCode && !usable) {
    tell("Not reading code: this folder isn't a checkout of one of the product's GitHub repositories.");
  }
  const code = usable ? await openSnapshot(usable) : null;
  const { orgId, productId } = target;
  const { investigationId } = await api<{ investigationId: string }>({
    op: "start",
    orgId,
    productId,
    sentryIssueId: options.issueId,
    ...(options.incidentId ? { incidentId: options.incidentId } : {}),
    ...(code ? { code: { repoFullName: code.repoFullName, commitSha: code.commitSha } } : {}),
  });
  tell(`Investigating issue ${options.issueId} of ${target.productName} (read-only). This can take a few minutes.`);
  const submission = createSubmissionStore();
  const result = await runConfined(
    {
      systemPrompt: INVESTIGATION_SYSTEM_PROMPT,
      prompt: INVESTIGATION_PROMPT,
      tools: investigationTools({ api, orgId, investigationId, code, submission }),
      model: options.model,
      signal: options.signal,
    },
    confined,
  ).finally(() => (submission.getState().record ? undefined : reportFailure(api, orgId, investigationId)));
  const { record, problem } = submission.getState();
  return { target, record, problem: record ? null : problemOf(result, problem), result };
}

export async function showInvestigation(id: string, product: string | undefined, api: InvestigationApi = callInvestigations) {
  const { targets } = await api<{ targets: InvestigationTarget[] }>({ op: "targets" });
  const orgIds = [...new Set(targets.filter((t) => !product || matchesProduct(t, product)).map((t) => t.orgId))];
  const found = await Promise.all(
    orgIds.map((orgId) =>
      api<{ investigation: InvestigationRecord }>({ op: "get", orgId, investigationId: id }).then(
        ({ investigation }) => investigation,
        (error: unknown) => {
          if (error instanceof InvestigationApiError && error.code === "not_found") return null;
          throw error;
        },
      ),
    ),
  );
  return found.find((record) => record !== null) ?? null;
}
