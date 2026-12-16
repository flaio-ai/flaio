// MIRROR of flaio-app packages/shared/src/live-sessions.ts — keep the two in sync.
// ---------------------------------------------------------------------------
// Live work contracts (round 3): what a session needs from a person
// (attention), what an orchestrator plans to do (plan), how a teammate answers,
// and the read-only conversation view of sessions Flaio did not start
// (kind "observed", reported by the local flaio daemon).
//
// Everything that crosses the wire from a CLI or a browser is untrusted:
// receivers run the sanitize* helpers below and drop what does not parse.
// Mirrored in the CLI (code-relay src/contracts/): keep the two in sync.
// ---------------------------------------------------------------------------

// ---- Attention -------------------------------------------------------------

/**
 * question: the agent asked something (Notification / waiting_input).
 * approval: a tool permission prompt (PermissionRequest / PreToolUse).
 * ci_failed: a check failed on the session's PR.
 * stuck: the agent looks stuck (no progress, repeated failure).
 */
export const SESSION_ATTENTION_KINDS = ["question", "approval", "ci_failed", "stuck"] as const;
export type SessionAttentionKind = (typeof SESSION_ATTENTION_KINDS)[number];

export const LIVE_SESSION_LIMITS = {
  /** SessionAttention.text, AttentionAnswer text */
  text: 2000,
  /** one option label */
  option: 200,
  /** most options on one attention item */
  options: 10,
  /** most open attention items per session */
  attentionPerSession: 10,
  /** ids: requestId, step id, session ids */
  id: 128,
  /** tool name on an approval */
  toolName: 128,
  /** OrchestratorPlanStep.title */
  stepTitle: 200,
  /** most steps in one plan */
  planSteps: 50,
  /** ObservedTranscriptEvent.text */
  transcriptText: 8000,
  /** most transcript events in one message */
  transcriptEventsPerMessage: 50,
  /** OwnerName shown next to a session */
  ownerName: 120,
} as const;

/** Something a session needs from a person. Text and options are agent-written: untrusted. */
export interface SessionAttention {
  kind: SessionAttentionKind;
  /** The question or prompt text, as the agent wrote it. Untrusted. */
  text: string;
  /** Choices offered, when the prompt has fixed answers. Untrusted. */
  options?: string[];
  /** Unique per prompt; an answer must quote it. */
  requestId: string;
  /** epoch ms */
  createdAt: number;
  /** Tool waiting for permission (kind "approval"). */
  toolName?: string;
}

/**
 * How a person answers an attention item.
 * allow / deny: a permission prompt. option: one of the offered options.
 * text: free text (typed into the PTY, or delivered on the next Stop for an
 * observed session).
 */
export type AttentionAnswer =
  | { type: "allow" }
  | { type: "deny"; reason?: string }
  | { type: "option"; option: string }
  | { type: "text"; text: string };

// ---- Orchestrator plan -------------------------------------------------------

export const ORCHESTRATOR_PLAN_STEP_STATUSES = ["pending", "running", "blocked", "done", "failed"] as const;
export type OrchestratorPlanStepStatus = (typeof ORCHESTRATOR_PLAN_STEP_STATUSES)[number];

export interface OrchestratorPlanStep {
  id: string;
  /** Agent-written. Untrusted. */
  title: string;
  status: OrchestratorPlanStepStatus;
  /** Flaio session id of the worker running the step. */
  childSessionId?: string;
  /** Pull request the step produced. */
  prNumber?: number;
}

/** The orchestrator's current plan. Each cli_orchestrator_plan replaces the previous one. */
export interface OrchestratorPlan {
  steps: OrchestratorPlanStep[];
  /** epoch ms of the last change */
  updatedAt: number;
}

/** Counts per status, for progress bars ("3/5 done"). */
export function planProgress(plan: OrchestratorPlan): Record<OrchestratorPlanStepStatus, number> & { total: number } {
  const counts = { pending: 0, running: 0, blocked: 0, done: 0, failed: 0, total: plan.steps.length };
  for (const step of plan.steps) counts[step.status] += 1;
  return counts;
}

// ---- Observed sessions: read-only conversation view ----------------------------

export const OBSERVED_TRANSCRIPT_ROLES = ["user", "assistant", "tool"] as const;
export type ObservedTranscriptRole = (typeof OBSERVED_TRANSCRIPT_ROLES)[number];

/**
 * One conversation turn of an observed session, read by the daemon from the
 * local transcript. The transcript itself never leaves the machine; only
 * these capped excerpts do. Untrusted.
 */
export interface ObservedTranscriptEvent {
  /** Stable per event (the daemon uses the transcript line uuid) so re-sends dedupe. */
  id: string;
  role: ObservedTranscriptRole;
  text: string;
  /** Tool name for role "tool". */
  toolName?: string;
  /** epoch ms */
  at: number;
}

// ---- Sanitisers ----------------------------------------------------------------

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

/** One attention item from an untrusted message, or null. Long text is cut, never rejected. */
export function sanitizeSessionAttention(input: unknown): SessionAttention | null {
  if (!isRecord(input)) return null;
  if (!oneOf(SESSION_ATTENTION_KINDS, input.kind)) return null;
  const requestId = boundedId(input.requestId, LIVE_SESSION_LIMITS.id);
  const createdAt = epochMs(input.createdAt);
  const text = cappedText(input.text, LIVE_SESSION_LIMITS.text);
  if (requestId === undefined || createdAt === undefined || text === undefined) return null;
  const out: SessionAttention = { kind: input.kind, text, requestId, createdAt };
  if (Array.isArray(input.options)) {
    const options = input.options
      .map((o) => cappedText(o, LIVE_SESSION_LIMITS.option))
      .filter((o): o is string => o !== undefined)
      .slice(0, LIVE_SESSION_LIMITS.options);
    if (options.length > 0) out.options = options;
  }
  const toolName = boundedId(input.toolName, LIVE_SESSION_LIMITS.toolName);
  if (toolName !== undefined) out.toolName = toolName;
  return out;
}

/** The open attention set of a session: valid items only, one per requestId, capped. */
export function sanitizeSessionAttentionList(input: unknown): SessionAttention[] {
  if (!Array.isArray(input)) return [];
  const out: SessionAttention[] = [];
  const seen = new Set<string>();
  for (const raw of input) {
    if (out.length >= LIVE_SESSION_LIMITS.attentionPerSession) break;
    const item = sanitizeSessionAttention(raw);
    if (item === null || seen.has(item.requestId)) continue;
    seen.add(item.requestId);
    out.push(item);
  }
  return out;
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
  const steps: OrchestratorPlanStep[] = [];
  const seen = new Set<string>();
  for (const raw of input.steps) {
    if (steps.length >= LIVE_SESSION_LIMITS.planSteps) break;
    if (!isRecord(raw)) continue;
    const id = boundedId(raw.id, LIVE_SESSION_LIMITS.id);
    const title = cappedText(raw.title, LIVE_SESSION_LIMITS.stepTitle);
    if (id === undefined || title === undefined || seen.has(id)) continue;
    if (!oneOf(ORCHESTRATOR_PLAN_STEP_STATUSES, raw.status)) continue;
    const step: OrchestratorPlanStep = { id, title, status: raw.status };
    const child = boundedId(raw.childSessionId, LIVE_SESSION_LIMITS.id);
    if (child !== undefined && child !== orchestratorSessionId) step.childSessionId = child;
    if (typeof raw.prNumber === "number" && Number.isInteger(raw.prNumber) && raw.prNumber > 0) {
      step.prNumber = raw.prNumber;
    }
    seen.add(id);
    steps.push(step);
  }
  return { steps, updatedAt };
}

/** Transcript events from an untrusted message: valid ones only, text capped, at most one batch. */
export function sanitizeObservedTranscriptEvents(input: unknown): ObservedTranscriptEvent[] {
  if (!Array.isArray(input)) return [];
  const out: ObservedTranscriptEvent[] = [];
  for (const raw of input.slice(0, LIVE_SESSION_LIMITS.transcriptEventsPerMessage)) {
    if (!isRecord(raw) || !oneOf(OBSERVED_TRANSCRIPT_ROLES, raw.role)) continue;
    const id = boundedId(raw.id, LIVE_SESSION_LIMITS.id);
    const at = epochMs(raw.at);
    const text = cappedText(raw.text, LIVE_SESSION_LIMITS.transcriptText);
    if (id === undefined || at === undefined || text === undefined) continue;
    const event: ObservedTranscriptEvent = { id, role: raw.role, text, at };
    const toolName = boundedId(raw.toolName, LIVE_SESSION_LIMITS.toolName);
    if (toolName !== undefined) event.toolName = toolName;
    out.push(event);
  }
  return out;
}

/** Display name of a session owner, trimmed and capped; null when there is none. */
export function sanitizeOwnerName(value: unknown): string | null {
  return cappedText(value, LIVE_SESSION_LIMITS.ownerName) ?? null;
}
