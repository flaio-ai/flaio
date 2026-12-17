// MIRROR of flaio-app packages/shared/src/live-session-sanitize.ts — keep the two in sync.
// ---------------------------------------------------------------------------
// Sanitizers for the live work contracts (live-session-contracts.ts).
// Everything that crosses the wire from a CLI or a browser is untrusted:
// receivers run these and drop what does not parse. Re-exported by
// live-sessions.ts.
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
import { displayLine, displayText } from "./display-text.js";
import { isPresent, uniqueByKey } from "./unique-list.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A trimmed non-empty string of at most `max` characters, else undefined
 * (never truncated). Ids and tool names never hold control characters or
 * escape sequences, so one that does is refused, not cleaned.
 */
function boundedId(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > max) return undefined;
  return displayLine(trimmed, max) === trimmed ? trimmed : undefined;
}

/**
 * A trimmed non-empty string cut to `max` characters, else undefined. Only for
 * answers, which go to the session owner's own CLI as typed: display text
 * shown to others goes through displayLine / displayText instead.
 */
function cappedAnswerText(value: unknown, max: number): string | undefined {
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

/** `{ [key]: value }` when the value is present, else `{}`: spread into a result for optional fields. */
function optional<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, V>);
}

// ---- Attention -------------------------------------------------------------

function sanitizeAttentionResolution(raw: unknown): AttentionResolution | null {
  if (!isRecord(raw)) return null;
  const requestId = boundedId(raw.requestId, LIVE_SESSION_LIMITS.id);
  const at = epochMs(raw.at);
  if (requestId === undefined || at === undefined) return null;
  return oneOf(ATTENTION_RESOLUTION_REASONS, raw.reason) ? { requestId, reason: raw.reason, at } : null;
}

/** Resolutions from an untrusted message: valid items only, one per requestId, capped. */
export function sanitizeAttentionResolutions(input: unknown): AttentionResolution[] {
  if (!Array.isArray(input)) return [];
  const valid = input
    .slice(0, LIVE_SESSION_LIMITS.attentionPerSession * 2)
    .map(sanitizeAttentionResolution)
    .filter(isPresent);
  return uniqueByKey(valid, (resolution) => resolution.requestId);
}

/** One attention item's offered options, cut and capped; undefined when none is left. */
function attentionOptions(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const options = value
    .map((o) => displayLine(o, LIVE_SESSION_LIMITS.option))
    .filter((o): o is string => o !== undefined)
    .slice(0, LIVE_SESSION_LIMITS.options);
  return options.length > 0 ? options : undefined;
}

/** One attention item from an untrusted message, or null. Long text is cut, never rejected. */
export function sanitizeSessionAttention(input: unknown): SessionAttention | null {
  if (!isRecord(input)) return null;
  if (!oneOf(SESSION_ATTENTION_KINDS, input.kind)) return null;
  const requestId = boundedId(input.requestId, LIVE_SESSION_LIMITS.id);
  const createdAt = epochMs(input.createdAt);
  const text = displayText(input.text, LIVE_SESSION_LIMITS.text);
  if (requestId === undefined || createdAt === undefined || text === undefined) return null;
  return {
    kind: input.kind,
    text,
    requestId,
    createdAt,
    ...optional("options", attentionOptions(input.options)),
    ...optional("toolName", boundedId(input.toolName, LIVE_SESSION_LIMITS.toolName)),
  };
}

/** The open attention set of a session: valid items only, one per requestId, capped. */
export function sanitizeSessionAttentionList(input: unknown): SessionAttention[] {
  if (!Array.isArray(input)) return [];
  const valid = input.map(sanitizeSessionAttention).filter(isPresent);
  return uniqueByKey(valid, (item) => item.requestId, LIVE_SESSION_LIMITS.attentionPerSession);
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
      const reason = cappedAnswerText(input.reason, LIVE_SESSION_LIMITS.text);
      return reason === undefined ? { type: "deny" } : { type: "deny", reason };
    }
    case "option": {
      if (typeof input.option !== "string") return null;
      if (offered !== undefined && !offered.includes(input.option)) return null;
      const option = boundedId(input.option, LIVE_SESSION_LIMITS.option);
      return option === undefined ? null : { type: "option", option };
    }
    case "text": {
      const text = cappedAnswerText(input.text, LIVE_SESSION_LIMITS.text);
      return text === undefined ? null : { type: "text", text };
    }
    default:
      return null;
  }
}

// ---- Observed sessions -------------------------------------------------------

/** Observed identity from an untrusted message, or null. */
export function sanitizeObservedSessionInfo(input: unknown): ObservedSessionInfo | null {
  if (!isRecord(input)) return null;
  const claudeSessionId = boundedId(input.claudeSessionId, LIVE_SESSION_LIMITS.id);
  if (claudeSessionId === undefined) return null;
  return {
    claudeSessionId,
    ...optional("claudePid", positiveInteger(input.claudePid)),
    ...optional("entrypoint", boundedId(input.entrypoint, OBSERVED_ENTRYPOINT_MAX)),
  };
}

function sanitizeObservedTranscriptEvent(raw: unknown): ObservedTranscriptEvent | null {
  if (!isRecord(raw) || !oneOf(OBSERVED_TRANSCRIPT_ROLES, raw.role)) return null;
  const id = boundedId(raw.id, LIVE_SESSION_LIMITS.id);
  const at = epochMs(raw.at);
  const text = displayText(raw.text, LIVE_SESSION_LIMITS.transcriptText);
  if (id === undefined || at === undefined || text === undefined) return null;
  return { id, role: raw.role, text, at, ...optional("toolName", boundedId(raw.toolName, LIVE_SESSION_LIMITS.toolName)) };
}

/** Transcript events from an untrusted message: valid ones only, text capped, at most one batch. */
export function sanitizeObservedTranscriptEvents(input: unknown): ObservedTranscriptEvent[] {
  if (!Array.isArray(input)) return [];
  return input
    .slice(0, LIVE_SESSION_LIMITS.transcriptEventsPerMessage)
    .map(sanitizeObservedTranscriptEvent)
    .filter(isPresent);
}

/** Display name of a session owner, control-free, trimmed and capped; null when there is none. */
export function sanitizeOwnerName(value: unknown): string | null {
  return displayLine(value, LIVE_SESSION_LIMITS.ownerName) ?? null;
}

// ---- Orchestrator plan -------------------------------------------------------

function sanitizePlanStep(raw: unknown, orchestratorSessionId: string | undefined): OrchestratorPlanStep | null {
  if (!isRecord(raw)) return null;
  const id = boundedId(raw.id, LIVE_SESSION_LIMITS.id);
  const title = displayLine(raw.title, LIVE_SESSION_LIMITS.stepTitle);
  if (id === undefined || title === undefined) return null;
  if (!oneOf(ORCHESTRATOR_PLAN_STEP_STATUSES, raw.status)) return null;
  const child = boundedId(raw.childSessionId, LIVE_SESSION_LIMITS.id);
  return {
    id,
    title,
    status: raw.status,
    ...optional("childSessionId", child === orchestratorSessionId ? undefined : child),
    ...optional("prNumber", positiveInteger(raw.prNumber)),
  };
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
  const valid = input.steps.map((raw: unknown) => sanitizePlanStep(raw, orchestratorSessionId)).filter(isPresent);
  return { steps: uniqueByKey(valid, (step) => step.id, LIVE_SESSION_LIMITS.planSteps), updatedAt };
}
