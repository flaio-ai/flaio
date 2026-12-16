// ---------------------------------------------------------------------------
// Pure helpers of the observed-sessions registry: immutable map and set
// updates, session lookups, attention bookkeeping and transcript batching.
// ---------------------------------------------------------------------------

import type { AttentionResolution } from "../contracts/live-sessions.js";
import type { ResolvedStatus } from "../agents/sideband/status-resolver.js";
import { stableKey, type ObservedSession, type OpenItem } from "./observed-session-model.js";

/** A copy of `map` with `key` set; an existing key keeps its position. */
export function mapWith<K, V>(map: ReadonlyMap<K, V>, key: K, value: V): ReadonlyMap<K, V> {
  return new Map([...map, [key, value]]);
}

/** A copy of `map` without `keys`. */
export function mapWithout<K, V>(map: ReadonlyMap<K, V>, ...keys: K[]): ReadonlyMap<K, V> {
  return new Map([...map].filter(([k]) => !keys.includes(k)));
}

/** `key` moved to the newest position with `value`; only the newest `max` entries are kept. */
export function mapWithNewest<K, V>(map: ReadonlyMap<K, V>, key: K, value: V, max: number): ReadonlyMap<K, V> {
  return new Map([...mapWithout(map, key), [key, value] as const].slice(-max));
}

/** `value` added at the newest position (unless present); only the newest `max` values are kept. */
export function setWithNewest<T>(set: ReadonlySet<T>, value: T, max: number): ReadonlySet<T> {
  return set.has(value) ? set : new Set([...set, value].slice(-max));
}

/** The resolution of `entry.requestId` replaced by `entry`, bounded like the relay's sanitiser. */
export function appendResolution(
  resolved: readonly AttentionResolution[],
  entry: AttentionResolution,
  max: number,
): readonly AttentionResolution[] {
  const next = [...resolved.filter((r) => r.requestId !== entry.requestId), entry];
  return next.length > max ? next.slice(-max) : next;
}

/** Same status, detail and tool: nothing to send. */
export function sameStatus(prev: ResolvedStatus | null, next: ResolvedStatus): boolean {
  return (
    prev !== null &&
    prev.agentStatus === next.agentStatus &&
    stableKey(prev.detailed) === stableKey(next.detailed) &&
    prev.toolName === next.toolName
  );
}

/** The least recently active session (the first one on ties); null when there is none. */
export function leastRecentlyActive(sessions: Iterable<ObservedSession>): ObservedSession | null {
  return [...sessions].reduce<ObservedSession | null>(
    (oldest, s) => (!oldest || s.lastEventAt < oldest.lastEventAt ? s : oldest),
    null,
  );
}

/**
 * The session of a claude process: the one in `cwd` wins, else its most
 * recently active one (the first one on ties). Null without a pid.
 */
export function sessionOfProcess(sessions: Iterable<ObservedSession>, claudePid: number, cwd: string): string | null {
  if (claudePid <= 0) return null;
  const ofProcess = [...sessions].filter((s) => s.claudePid === claudePid);
  const inCwd = cwd ? ofProcess.find((s) => s.cwd === cwd) : undefined;
  if (inCwd) return inCwd.sessionId;
  const best = ofProcess.reduce<ObservedSession | null>(
    (current, s) => (!current || s.lastEventAt > current.lastEventAt ? s : current),
    null,
  );
  return best?.sessionId ?? null;
}

/** Open permission items a PostToolUse / PermissionDenied settles: the exact call, else any call of the tool. */
export function matchingPermissionIds(
  items: Iterable<OpenItem>,
  toolName: string | null,
  toolInputKey: string,
): ReadonlySet<string> {
  const permissionItems = [...items].filter((i) => i.ctx.channel !== "prompt");
  const exact = permissionItems.filter((i) => i.toolName === toolName && i.toolInputKey === toolInputKey);
  const matches = exact.length > 0 ? exact : permissionItems.filter((i) => i.toolName === toolName);
  return new Set(matches.map((i) => i.attention.requestId));
}

/** The question text of an AskUserQuestion tool_input (its first question). */
export function firstQuestionText(toolInput: Record<string, unknown>): string | undefined {
  const questions = toolInput.questions;
  const first = Array.isArray(questions) ? (questions[0] as unknown) : null;
  return first && typeof first === "object" && typeof (first as Record<string, unknown>).question === "string"
    ? ((first as Record<string, unknown>).question as string)
    : undefined;
}

/** `items` cut into consecutive batches of at most `size`. */
export function inBatches<T>(items: readonly T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
}
