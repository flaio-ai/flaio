import { parseWorkspaceList, type WorkspaceEntry } from "../account/workspace-selection.js";
import { apiRequest } from "./ticket-client.js";

export type ApiRequest = (path: string, options?: RequestInit) => Promise<Response>;

const LIST_TIMEOUT_MS = 15_000;

/**
 * The workspaces the signed-in user may act in (GET /api/workspaces on the
 * relay): personal plus the orgs whose membership the server has verified.
 */
export async function fetchWorkspaces(request: ApiRequest = apiRequest): Promise<WorkspaceEntry[]> {
  let res: Response;
  try {
    res = await request("/api/workspaces", { signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // apiRequest's own sign-in errors are already user-facing.
    if (/flaio login/.test(message)) throw err;
    throw new Error(`Could not reach the Flaio relay to list workspaces: ${message}`, { cause: err });
  }
  if (res.status === 404) {
    throw new Error("This Flaio relay does not list workspaces yet. Try again after it is updated.");
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: unknown };
    const reason = typeof body.error === "string" ? body.error : res.statusText || `HTTP ${res.status}`;
    throw new Error(`Failed to list workspaces: ${reason}`);
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new Error("The server sent an invalid workspace list");
  }
  return parseWorkspaceList(body);
}
