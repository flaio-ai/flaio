// `flaio workspace list | use | current`. Each returns an exit code; main.tsx
// wires them to commander, the settings store and the relay API.

import type { WorkspaceConfig } from "../config/config.js";
import {
  PERSONAL_KEYWORD,
  currentWorkspace,
  formatWorkspaceList,
  resolveWorkspace,
  workspaceConfigFor,
  type WorkspaceEntry,
} from "./workspace-selection.js";

export interface WorkspaceCommandDeps {
  /** uid of the signed-in account, or null when signed out. */
  uid: string | null;
  /** The stored choice (settings.json `workspace`). */
  config: WorkspaceConfig;
  /** GET /api/workspaces. Rejects with a user-facing message. */
  fetchWorkspaces: () => Promise<WorkspaceEntry[]>;
  /** Persist the choice (settings store + settings.json). */
  saveWorkspace: (workspace: WorkspaceConfig) => void;
  out: (text: string) => void;
  err: (text: string) => void;
}

const NOT_SIGNED_IN = "Not logged in. Run `flaio login` first.\n";
const APPLY_HINT = "A flaio TUI that is already running keeps its workspace until you restart it.\n";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function runWorkspaceList(deps: WorkspaceCommandDeps, opts: { json?: boolean } = {}): Promise<number> {
  if (!deps.uid) {
    deps.err(NOT_SIGNED_IN);
    return 1;
  }
  let entries: WorkspaceEntry[];
  try {
    entries = await deps.fetchWorkspaces();
  } catch (err) {
    deps.err(`${errorMessage(err)}\n`);
    return 1;
  }
  const current = currentWorkspace(deps.config, deps.uid);
  if (opts.json) {
    deps.out(JSON.stringify(entries.map((e) => ({ ...e, current: e.id === current?.id })), null, 2) + "\n");
    return 0;
  }
  deps.out(formatWorkspaceList(entries, current?.id ?? null));
  if (current && !entries.some((e) => e.id === current.id)) {
    deps.out(
      `\nThe selected workspace ${current.id} is no longer one of yours; the relay treats this machine as personal.\n` +
        "Run `flaio workspace use personal` or pick another one.\n",
    );
  }
  return 0;
}

export async function runWorkspaceUse(deps: WorkspaceCommandDeps, query: string): Promise<number> {
  if (!deps.uid) {
    deps.err(NOT_SIGNED_IN);
    return 1;
  }

  // Personal needs no lookup: it is always allowed, even offline.
  if (query.trim().toLowerCase() === PERSONAL_KEYWORD) {
    deps.saveWorkspace({});
    deps.out(`Now using workspace: Personal\n${APPLY_HINT}`);
    return 0;
  }

  let entries: WorkspaceEntry[];
  try {
    entries = await deps.fetchWorkspaces();
  } catch (err) {
    deps.err(`${errorMessage(err)}\nThe workspace was not changed.\n`);
    return 1;
  }
  const resolved = resolveWorkspace(query, entries);
  if (!resolved.ok) {
    deps.err(`${resolved.error}\n`);
    return 1;
  }
  const ws = resolved.workspace;
  deps.saveWorkspace(workspaceConfigFor(ws, deps.uid));
  const label = ws.kind === "personal" ? "Personal" : `${ws.name} (${ws.id})`;
  deps.out(`Now using workspace: ${label}\n${APPLY_HINT}`);
  return 0;
}

export function runWorkspaceCurrent(deps: Pick<WorkspaceCommandDeps, "uid" | "config" | "out" | "err">, opts: { json?: boolean } = {}): number {
  const current = currentWorkspace(deps.config, deps.uid);
  if (!current) {
    deps.err(NOT_SIGNED_IN);
    return 1;
  }
  if (opts.json) {
    deps.out(JSON.stringify(current, null, 2) + "\n");
    return 0;
  }
  deps.out(current.kind === "personal" ? `Personal (${current.id})\n` : `${current.name} (${current.id})\n`);
  return 0;
}
