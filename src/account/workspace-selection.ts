// ---------------------------------------------------------------------------
// The workspace (tenant) this machine works in: `flaio workspace list|use|current`,
// the runner registration and the status bar (design doc §3.6).
//
// Not to be confused with src/workspace/, which prepares ticket checkouts.
//
// Only an org workspace is stored in settings.json (`workspace.id`); no id
// means the personal workspace `u_{uid}`. The relay is the authority: it keeps
// an org workspace on a runner only for a verified member, so everything here
// is a request, never a grant.
// ---------------------------------------------------------------------------

import { z } from "zod";
import type { WorkspaceConfig } from "../config/config.js";
import { parseWorkspaceId, personalWorkspaceId, type WorkspaceKind } from "../contracts/workspace.js";

/** What `use personal` (any case) selects. */
export const PERSONAL_KEYWORD = "personal";
export const PERSONAL_WORKSPACE_NAME = "Personal";

/** One workspace the user may act in, as GET /api/workspaces lists it. */
export interface WorkspaceEntry {
  id: string;
  kind: WorkspaceKind;
  name: string;
}

const WorkspaceEntrySchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["personal", "org"]),
  name: z.string(),
});

const WorkspaceListSchema = z.object({ workspaces: z.array(WorkspaceEntrySchema) });

/**
 * Validate a GET /api/workspaces body. Entries whose id does not match their
 * kind are dropped (a personal id is never offered as an org and vice versa).
 * Throws when the body is not a workspace list at all.
 */
export function parseWorkspaceList(body: unknown): WorkspaceEntry[] {
  const parsed = WorkspaceListSchema.safeParse(body);
  if (!parsed.success) throw new Error("The server sent an invalid workspace list");
  return parsed.data.workspaces
    .filter((w) => parseWorkspaceId(w.id)?.kind === w.kind)
    .map((w) => ({ id: w.id, kind: w.kind, name: w.name.trim() || w.id }));
}

export type WorkspaceResolution =
  | { ok: true; workspace: WorkspaceEntry }
  | { ok: false; error: string };

function describe(entry: WorkspaceEntry): string {
  return entry.name === entry.id ? entry.id : `${entry.name} (${entry.id})`;
}

/**
 * Find the workspace `query` names among `entries`: `personal`, an exact id,
 * or a name (case-insensitive). A name shared by several workspaces is
 * rejected with the ids to pick from; so is anything not in the list.
 */
export function resolveWorkspace(query: string, entries: readonly WorkspaceEntry[]): WorkspaceResolution {
  const q = query.trim();
  if (q === "") return { ok: false, error: "Name a workspace: an id, a name or \"personal\"." };

  if (q.toLowerCase() === PERSONAL_KEYWORD) {
    const personal = entries.find((e) => e.kind === "personal");
    return personal
      ? { ok: true, workspace: personal }
      : { ok: false, error: "The server did not list a personal workspace for this account." };
  }

  const byId = entries.find((e) => e.id === q);
  if (byId) return { ok: true, workspace: byId };

  const lower = q.toLowerCase();
  const [first, ...others] = entries.filter((e) => e.name.toLowerCase() === lower);
  if (first && others.length === 0) return { ok: true, workspace: first };
  if (first) {
    const options = [first, ...others].map((e) => `  ${describe(e)}`).join("\n");
    return {
      ok: false,
      error:
        `"${q}" matches ${others.length + 1} workspaces:\n${options}\n` +
        `Use the id instead, e.g. flaio workspace use ${first.id}`,
    };
  }

  return {
    ok: false,
    error: `Unknown workspace "${q}". Run \`flaio workspace list\` to see the workspaces you belong to.`,
  };
}

/** What settings.json stores for a chosen workspace. Personal stores nothing. */
export function workspaceConfigFor(entry: WorkspaceEntry, uid: string): WorkspaceConfig {
  if (entry.kind === "personal") return {};
  return { id: entry.id, name: entry.name, uid };
}

/**
 * The org workspace the stored choice selects for the signed-in account, or
 * null for personal. A choice made by another account (or with no known
 * account) counts as personal.
 */
export function selectedOrgWorkspace(
  config: WorkspaceConfig,
  uid: string | null,
): { id: string; name: string } | null {
  if (!config.id || !uid || config.uid !== uid) return null;
  if (parseWorkspaceId(config.id)?.kind !== "org") return null;
  return { id: config.id, name: config.name?.trim() || config.id };
}

/**
 * `workspaceId` for cli_runner_register: the selected org, or undefined
 * (personal, which is also what an older relay assumes).
 */
export function registrationWorkspaceId(config: WorkspaceConfig, uid: string | null): string | undefined {
  return selectedOrgWorkspace(config, uid)?.id;
}

/** The current workspace as `flaio workspace current` and the status bar show it. */
export function currentWorkspace(config: WorkspaceConfig, uid: string | null): WorkspaceEntry | null {
  const org = selectedOrgWorkspace(config, uid);
  if (org) return { id: org.id, kind: "org", name: org.name };
  if (!uid) return null;
  try {
    return { id: personalWorkspaceId(uid), kind: "personal", name: PERSONAL_WORKSPACE_NAME };
  } catch {
    return null;
  }
}

/** Short label for the status bar; null when signed out. */
export function workspaceStatusLabel(config: WorkspaceConfig, uid: string | null, maxLength = 24): string | null {
  const ws = currentWorkspace(config, uid);
  if (!ws) return null;
  return ws.name.length > maxLength ? `${ws.name.slice(0, maxLength - 1)}…` : ws.name;
}

/** Rows for `flaio workspace list`; the current one is marked with `*`. */
export function formatWorkspaceList(entries: readonly WorkspaceEntry[], currentId: string | null): string {
  const idWidth = Math.max(2, ...entries.map((e) => e.id.length));
  const lines = [`  ${"ID".padEnd(idWidth)}  ${"KIND".padEnd(8)}  NAME`];
  for (const e of entries) {
    const mark = e.id === currentId ? "*" : " ";
    lines.push(`${mark} ${e.id.padEnd(idWidth)}  ${e.kind.padEnd(8)}  ${e.name}`);
  }
  return lines.join("\n") + "\n";
}
