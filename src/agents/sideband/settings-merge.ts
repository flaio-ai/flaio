// ---------------------------------------------------------------------------
// Merging Flaio's hook entries into an agent CLI's settings JSON
// (~/.claude/settings.json, ~/.gemini/settings.json, ~/.copilot/settings.json).
//
// Reads and writes go through global-setup-io: a file that does not parse is
// never replaced (it is copied aside and the merge is refused with a message),
// writes are atomic and keep the file's mode, and a new file is created 0600.
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { readSettingsFile, writeSettingsFile, type ClaudeSettings } from "../../daemon/global-setup-io.js";

function isObj(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

/** The command of a hook entry: new format { matcher, hooks: [{ command }] } or old flat { command }. */
export function extractCommand(entry: Record<string, unknown>): string | null {
  const entryHooks = entry.hooks;
  const first: unknown = Array.isArray(entryHooks) ? entryHooks[0] : undefined;
  if (isObj(first) && typeof first.command === "string") return first.command;
  return typeof entry.command === "string" ? entry.command : null;
}

/**
 * A command as the shell would split it, quotes taken off: `"/a b/x.sh" ev`
 * and the unquoted `/a b/x.sh ev` an older Flaio wrote compare equal, so the
 * quoted entry replaces the old one instead of sitting next to it.
 */
export function unquotedCommand(command: string): string {
  return command.replace(/"((?:[^"\\]|\\.)*)"/g, (_match, inner: string) => inner.replace(/\\(["\\$`])/g, "$1"));
}

/** An event's list with `hook` appended, after removing any entry (old or new format) with the same command. */
function withHookEntry(existing: unknown[], hook: unknown): unknown[] {
  const cmd = isObj(hook) ? extractCommand(hook) : null;
  if (cmd === null) return [...existing, hook];
  const same = unquotedCommand(cmd);
  const kept = existing.filter((e) => {
    const other = isObj(e) ? extractCommand(e) : null;
    return other === null || unquotedCommand(other) !== same;
  });
  return [...kept, hook];
}

function mergeHookEvents(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  return Object.entries(source).reduce<Record<string, unknown>>((acc, [event, hooks]) => {
    if (!Array.isArray(hooks)) return acc;
    const current = acc[event];
    const start = Array.isArray(current) ? current : [];
    return { ...acc, [event]: hooks.reduce<unknown[]>(withHookEntry, start) };
  }, target);
}

/**
 * Deep merge where hook lists are merged per event: an entry with the same
 * command as one of ours is replaced, every other hook (the user's) is kept.
 */
export function deepMergeHooks(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  return Object.entries(source).reduce<Record<string, unknown>>((acc, [key, sourceVal]) => {
    const targetVal = acc[key];
    if (key === "hooks" && isObj(targetVal) && isObj(sourceVal)) return { ...acc, [key]: mergeHookEvents(targetVal, sourceVal) };
    if (isObj(targetVal) && isObj(sourceVal)) return { ...acc, [key]: deepMergeHooks(targetVal, sourceVal) };
    return { ...acc, [key]: sourceVal };
  }, target);
}

/** Where an unparseable settings file is copied: one copy per distinct content. */
export function unparseableBackupPath(filePath: string, content: Buffer): string {
  const digest = createHash("sha256").update(content).digest("hex").slice(0, 12);
  return `${filePath}.flaio-unparseable-${digest}`;
}

/** Copy the file aside (never over an existing file). Returns the copy's path, or null when it cannot be copied. */
async function backupUnparseable(filePath: string): Promise<string | null> {
  const content = await fs.readFile(filePath).catch(() => null);
  if (content === null) return null;
  const target = unparseableBackupPath(filePath, content);
  return fs
    .copyFile(filePath, target, fs.constants.COPYFILE_EXCL)
    .then(() => target)
    .catch((err: NodeJS.ErrnoException) => (err.code === "EEXIST" ? target : null));
}

function refusalMessage(filePath: string, reason: string, backup: string | null): string {
  const copy = backup ? ` A copy is at ${backup}.` : "";
  return `Flaio did not change ${filePath}: it could not be read as JSON (${reason}).${copy} Fix the file, then run Flaio again.`;
}

/** Settings as they are on disk ({} when missing). Rejects, after copying the file aside, when it does not parse. */
export async function readSettingsOrRefuse(filePath: string): Promise<ClaudeSettings> {
  return readSettingsFile(filePath).catch(async (err: unknown) => {
    const reason = err instanceof Error ? err.message : String(err);
    const backup = await backupUnparseable(filePath);
    throw new Error(refusalMessage(filePath, reason, backup));
  });
}

/**
 * Read a JSON settings file, deep-merge the patch, and write it back
 * atomically. User hooks are preserved. Rejects without writing when the
 * existing file cannot be parsed.
 */
export async function mergeSettingsFile(filePath: string, patch: Record<string, unknown>): Promise<void> {
  const existing = await readSettingsOrRefuse(filePath);
  await writeSettingsFile(filePath, deepMergeHooks(existing, patch));
}
