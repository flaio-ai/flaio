// ---------------------------------------------------------------------------
// Taking hook commands out of Claude settings (the plans of `flaio setup
// --global`, `--uninstall` and the legacy npx hook cleanup). Pure: the plan is
// computed first, the caller shows it, backs up and writes.
// ---------------------------------------------------------------------------

import type { ClaudeSettings } from "./global-setup-io.js";
import { isFlaioHookCommand, isLegacyFlaioHookCommand } from "./flaio-hook-commands.js";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function commandOf(hook: unknown): string | null {
  return isRecord(hook) && typeof hook.command === "string" ? hook.command : null;
}

export interface SettingsPlan {
  next: ClaudeSettings;
  /** Human-readable lines, one per change. Empty: nothing to do. */
  changes: string[];
}

/** What is left of one hook-list item once Flaio's hooks are taken out, and which commands went. */
interface SplitItem {
  kept: unknown[];
  removed: string[];
}

/** Which hook commands a split takes out: Flaio's own by default. */
export type HookCommandFilter = (command: string) => boolean;

function matchingCommandOf(hook: unknown, isOurs: HookCommandFilter): string | null {
  const cmd = commandOf(hook);
  return cmd !== null && isOurs(cmd) ? cmd : null;
}

/** One entry of an event's list. Old flat format: { type, command }; new: { matcher, hooks: [...] }. */
export function splitHookEntry(e: unknown, isOurs: HookCommandFilter = isFlaioHookCommand): SplitItem {
  if (!isRecord(e)) return { kept: [e], removed: [] };
  const flat = commandOf(e);
  if (flat !== null && !Array.isArray(e.hooks)) {
    return isOurs(flat) ? { kept: [], removed: [flat] } : { kept: [e], removed: [] };
  }
  if (!Array.isArray(e.hooks)) return { kept: [e], removed: [] };
  const userHooks = e.hooks.filter((h) => matchingCommandOf(h, isOurs) === null);
  const removed = e.hooks.map((h) => matchingCommandOf(h, isOurs)).filter((cmd): cmd is string => cmd !== null);
  return { kept: userHooks.length > 0 ? [{ ...e, hooks: userHooks }] : [], removed };
}

/** An event's whole list: the user's entries (and the user's part of mixed ones) stay, in order. */
export function splitHookEntries(entries: unknown[], isOurs: HookCommandFilter = isFlaioHookCommand): SplitItem {
  const parts = entries.map((e) => splitHookEntry(e, isOurs));
  return { kept: parts.flatMap((p) => p.kept), removed: parts.flatMap((p) => p.removed) };
}

function withoutKey(record: ClaudeSettings, key: string): ClaudeSettings {
  return Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));
}

/** Settings without the matching (by default: every Flaio) hook. Other hooks (and entries mixing both) keep the user's part. */
export function withoutFlaioHooks(
  settings: ClaudeSettings,
  isOurs: HookCommandFilter = isFlaioHookCommand,
): { next: ClaudeSettings; removed: Map<string, string[]> } {
  const clone: ClaudeSettings = structuredClone(settings);
  const hooks = clone.hooks;
  if (!isRecord(hooks)) return { next: clone, removed: new Map() };
  const events = Object.entries(hooks).map(([event, entries]) => ({
    event,
    entries,
    split: Array.isArray(entries) ? splitHookEntries(entries, isOurs) : null,
  }));
  const keptHooks = Object.fromEntries(
    events.flatMap(({ event, entries, split }): Array<[string, unknown]> => {
      if (split === null) return [[event, entries]];
      return split.kept.length > 0 ? [[event, split.kept]] : [];
    }),
  );
  const removed = new Map(
    events.flatMap(({ event, split }): Array<[string, string[]]> =>
      split !== null && split.removed.length > 0 ? [[event, split.removed]] : [],
    ),
  );
  const next = Object.keys(keptHooks).length === 0 ? withoutKey(clone, "hooks") : { ...clone, hooks: keptHooks };
  return { next, removed };
}

/** The plan's lines for one event: Flaio commands removed, duplicates dropped, commands added. */
export function eventChanges(event: string, old: string[], wanted: string[]): string[] {
  const removed = old.filter((c) => !wanted.includes(c));
  const added = wanted.filter((c) => !old.includes(c));
  const dupes = old.length - new Set(old).size;
  return [
    ...removed.map((c) => `${event}: remove ${c}`),
    ...(dupes > 0 && removed.length === 0 ? [`${event}: remove ${dupes} duplicate Flaio hook(s)`] : []),
    ...added.map((c) => `${event}: add ${c}`),
  ];
}

export function summarize(before: Map<string, string[]>, after: Record<string, ReadonlyArray<{ hooks: ReadonlyArray<{ command: string }> }>>): string[] {
  const events = [...new Set([...before.keys(), ...Object.keys(after)])].sort();
  return events.flatMap((event) =>
    eventChanges(
      event,
      before.get(event) ?? [],
      (after[event] ?? []).flatMap((e) => e.hooks.map((h) => h.command)),
    ),
  );
}

/** Stable structural comparison (key order ignored). */
export function sameJson(a: unknown, b: unknown): boolean {
  const norm = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(norm)
      : isRecord(v)
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])]))
        : v;
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

/** What `flaio setup --uninstall` will do: remove every Flaio hook, keep everything else. */
export function planGlobalUninstall(settings: ClaudeSettings, isLegacy: HookCommandFilter = isLegacyFlaioHookCommand): SettingsPlan {
  return planHookRemoval(settings, (c) => isFlaioHookCommand(c) || isLegacy(c));
}

/**
 * Remove only the legacy per-app hooks (`npx tsx …`), keep everything else,
 * Flaio's current hooks included. `isOurs` widens the match (legacy commands
 * the caller found to be inside a Flaio package).
 */
export function planLegacyHookCleanup(settings: ClaudeSettings, isOurs: HookCommandFilter = isLegacyFlaioHookCommand): SettingsPlan {
  return planHookRemoval(settings, isOurs);
}

/** Every hook command string in the settings (both entry formats). */
export function allHookCommands(settings: ClaudeSettings): string[] {
  const hooks = settings.hooks;
  if (!isRecord(hooks)) return [];
  return Object.values(hooks)
    .filter(Array.isArray)
    .flatMap((entries: unknown[]) =>
      entries.flatMap((e) => [commandOf(e), ...(isRecord(e) && Array.isArray(e.hooks) ? e.hooks.map(commandOf) : [])]),
    )
    .filter((c): c is string => c !== null);
}

function planHookRemoval(settings: ClaudeSettings, isOurs: HookCommandFilter): SettingsPlan {
  const { next, removed } = withoutFlaioHooks(settings, isOurs);
  if (sameJson(settings, next)) return { next: settings, changes: [] };
  return { next, changes: summarize(removed, {}) };
}
