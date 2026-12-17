// MIRROR of flaio-app packages/shared/src/live-sessions-sanitize.ts — keep the two in sync.
// ---------------------------------------------------------------------------
// Sanitisers of the live work contracts (./live-sessions.ts): everything that
// crosses the wire from a CLI or a browser is untrusted, so receivers run
// these and drop what does not parse. Re-exported from ./live-sessions.ts.
// ---------------------------------------------------------------------------

import {
  ATTENTION_RESOLUTION_REASONS,
  LIVE_SESSION_LIMITS,
  OBSERVED_ENTRYPOINT_MAX,
  OBSERVED_TRANSCRIPT_ROLES,
  ORCHESTRATOR_PLAN_STEP_STATUSES,
  SESSION_ATTENTION_KINDS,
  type AttentionAnswer,
  type AttentionResolution,
  type ObservedSessionInfo,
  type ObservedTranscriptEvent,
  type OrchestratorPlan,
  type OrchestratorPlanStep,
  type SessionAttention,
} from "./live-sessions.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A trimmed non-empty string of at most `max` characters, else undefined (never truncated). */
function boundedId(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 || trimmed.length > max ? undefined : trimmed;
}

/** A trimmed non-empty string cut to `max` characters, else undefined. For display text. */
function cappedText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed.slice(0, max);
}

function epochMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function oneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (list as readonly string[]).includes(value);
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** The items in order, keeping only the first item for each key. */
function firstPerKey<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
  const firstIndexByKey = new Map(items.map((item, index) => [keyOf(item), index] as const).reverse());
  return items.filter((item, index) => firstIndexByKey.get(keyOf(item)) === index);
}

/** One attention item from an untrusted message, or null. Long text is cut, never rejected. */
export function sanitizeSessionAttention(input: unknown): SessionAttention | null {
  if (!isRecord(input)) return null;
  if (!oneOf(SESSION_ATTENTION_KINDS, input.kind)) return null;
  const requestId = boundedId(input.requestId, LIVE_SESSION_LIMITS.id);
  const createdAt = epochMs(input.createdAt);
  const text = cappedText(input.text, LIVE_SESSION_LIMITS.text);
  if (requestId === undefined || createdAt === undefined || text === undefined) return null;
  const options = attentionOptions(input.options);
  const toolName = boundedId(input.toolName, LIVE_SESSION_LIMITS.toolName);
  return {
    kind: input.kind,
    text,
    requestId,
    createdAt,
    ...(options.length > 0 ? { options } : {}),
    ...(toolName !== undefined ? { toolName } : {}),
  };
}

function attentionOptions(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  return input
    .map((o) => cappedText(o, LIVE_SESSION_LIMITS.option))
    .filter((o): o is string => o !== undefined)
    .slice(0, LIVE_SESSION_LIMITS.options);
}

/** The open attention set of a session: valid items only, one per requestId, capped. */
export function sanitizeSessionAttentionList(input: unknown): SessionAttention[] {
  if (!Array.isArray(input)) return [];
  const valid = input.map(sanitizeSessionAttention).filter((item): item is SessionAttention => item !== null);
  return firstPerKey(valid, (item) => item.requestId).slice(0, LIVE_SESSION_LIMITS.attentionPerSession);
}

/**
 * An answer from a browser, or null. An option answer must name one of the
 * options the prompt offered (when `offered` is given), so a browser cannot
 * send an arbitrary string as a "choice".
 */
export function sanitizeAttentionAnswer(input: unknown, offered?: readonly string[]): AttentionAnswer | null {
  if (!isRecord(input)) return null;
  switch (input.type) {
    case "allow":
      return { type: "allow" };
    case "deny": {
      const reason = cappedText(input.reason, LIVE_SESSION_LIMITS.text);
      return reason === undefined ? { type: "deny" } : { type: "deny", reason };
    }
    case "option": {
      if (typeof input.option !== "string") return null;
      if (offered !== undefined && !offered.includes(input.option)) return null;
      const option = boundedId(input.option, LIVE_SESSION_LIMITS.option);
      return option === undefined ? null : { type: "option", option };
    }
    case "text": {
      const text = cappedText(input.text, LIVE_SESSION_LIMITS.text);
      return text === undefined ? null : { type: "text", text };
    }
    default:
      return null;
  }
}

/**
 * A plan from an untrusted message, or null when it is not a plan. Bad steps
 * are dropped, duplicate step ids keep the first, the list is capped, and a
 * step cannot point at the orchestrator's own session.
 */
export function sanitizeOrchestratorPlan(input: unknown, orchestratorSessionId?: string): OrchestratorPlan | null {
  if (!isRecord(input) || !Array.isArray(input.steps)) return null;
  const updatedAt = epochMs(input.updatedAt);
  if (updatedAt === undefined) return null;
  const valid = input.steps
    .map((raw) => sanitizePlanStep(raw, orchestratorSessionId))
    .filter((step): step is OrchestratorPlanStep => step !== null);
  const steps = firstPerKey(valid, (step) => step.id).slice(0, LIVE_SESSION_LIMITS.planSteps);
  return { steps, updatedAt };
}

function sanitizePlanStep(raw: unknown, orchestratorSessionId: string | undefined): OrchestratorPlanStep | null {
  if (!isRecord(raw)) return null;
  const id = boundedId(raw.id, LIVE_SESSION_LIMITS.id);
  const title = cappedText(raw.title, LIVE_SESSION_LIMITS.stepTitle);
  if (id === undefined || title === undefined) return null;
  if (!oneOf(ORCHESTRATOR_PLAN_STEP_STATUSES, raw.status)) return null;
  const child = boundedId(raw.childSessionId, LIVE_SESSION_LIMITS.id);
  const childSessionId = child !== orchestratorSessionId ? child : undefined;
  const prNumber = positiveInteger(raw.prNumber);
  return {
    id,
    title,
    status: raw.status,
    ...(childSessionId !== undefined ? { childSessionId } : {}),
    ...(prNumber !== undefined ? { prNumber } : {}),
  };
}

/** Transcript events from an untrusted message: valid ones only, text capped, at most one batch. */
export function sanitizeObservedTranscriptEvents(input: unknown): ObservedTranscriptEvent[] {
  if (!Array.isArray(input)) return [];
  return input
    .slice(0, LIVE_SESSION_LIMITS.transcriptEventsPerMessage)
    .map(sanitizeObservedTranscriptEvent)
    .filter((event): event is ObservedTranscriptEvent => event !== null);
}

function sanitizeObservedTranscriptEvent(raw: unknown): ObservedTranscriptEvent | null {
  if (!isRecord(raw) || !oneOf(OBSERVED_TRANSCRIPT_ROLES, raw.role)) return null;
  const id = boundedId(raw.id, LIVE_SESSION_LIMITS.id);
  const at = epochMs(raw.at);
  const text = cappedText(raw.text, LIVE_SESSION_LIMITS.transcriptText);
  if (id === undefined || at === undefined || text === undefined) return null;
  const toolName = boundedId(raw.toolName, LIVE_SESSION_LIMITS.toolName);
  return { id, role: raw.role, text, at, ...(toolName !== undefined ? { toolName } : {}) };
}

/** Display name of a session owner, trimmed and capped; null when there is none. */
export function sanitizeOwnerName(value: unknown): string | null {
  return cappedText(value, LIVE_SESSION_LIMITS.ownerName) ?? null;
}

/** Resolutions from an untrusted message: valid items only, one per requestId, capped. */
export function sanitizeAttentionResolutions(input: unknown): AttentionResolution[] {
  if (!Array.isArray(input)) return [];
  const valid = input
    .slice(0, LIVE_SESSION_LIMITS.attentionPerSession * 2)
    .map(sanitizeAttentionResolution)
    .filter((item): item is AttentionResolution => item !== null);
  return firstPerKey(valid, (item) => item.requestId);
}

function sanitizeAttentionResolution(raw: unknown): AttentionResolution | null {
  if (!isRecord(raw)) return null;
  const requestId = boundedId(raw.requestId, LIVE_SESSION_LIMITS.id);
  const at = epochMs(raw.at);
  if (requestId === undefined || at === undefined) return null;
  if (!oneOf(ATTENTION_RESOLUTION_REASONS, raw.reason)) return null;
  return { requestId, reason: raw.reason, at };
}

/** Observed identity from an untrusted message, or null. */
export function sanitizeObservedSessionInfo(input: unknown): ObservedSessionInfo | null {
  if (!isRecord(input)) return null;
  const claudeSessionId = boundedId(input.claudeSessionId, LIVE_SESSION_LIMITS.id);
  if (claudeSessionId === undefined) return null;
  const claudePid = positiveInteger(input.claudePid);
  const entrypoint = boundedId(input.entrypoint, OBSERVED_ENTRYPOINT_MAX);
  return {
    claudeSessionId,
    ...(claudePid !== undefined ? { claudePid } : {}),
    ...(entrypoint !== undefined ? { entrypoint } : {}),
  };
}
