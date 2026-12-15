import { describe, expect, it, vi } from "vitest";
import { fetchWorkspaces } from "./workspace-client.js";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("fetchWorkspaces", () => {
  it("returns the validated list from GET /api/workspaces", async () => {
    const request = vi.fn(async () =>
      json(200, { workspaces: [{ id: "u_user_1", kind: "personal", name: "Personal" }, { id: "org_a", kind: "org", name: "A" }] }),
    );
    expect(await fetchWorkspaces(request)).toEqual([
      { id: "u_user_1", kind: "personal", name: "Personal" },
      { id: "org_a", kind: "org", name: "A" },
    ]);
    expect(request).toHaveBeenCalledWith("/api/workspaces", expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it("explains a relay that predates the endpoint", async () => {
    await expect(fetchWorkspaces(async () => new Response("", { status: 404 }))).rejects.toThrow(
      "does not list workspaces yet",
    );
  });

  it("surfaces the server's error message", async () => {
    await expect(fetchWorkspaces(async () => json(503, { error: "Could not load workspaces, try again" }))).rejects.toThrow(
      "Failed to list workspaces: Could not load workspaces, try again",
    );
  });

  it("wraps network failures, but passes sign-in errors through", async () => {
    await expect(
      fetchWorkspaces(async () => {
        throw new TypeError("fetch failed");
      }),
    ).rejects.toThrow("Could not reach the Flaio relay to list workspaces: fetch failed");
    await expect(
      fetchWorkspaces(async () => {
        throw new Error("Not logged in. Run `flaio login` first.");
      }),
    ).rejects.toThrow("Not logged in. Run `flaio login` first.");
  });

  it("rejects a body that is not a workspace list", async () => {
    await expect(fetchWorkspaces(async () => new Response("<html>", { status: 200 }))).rejects.toThrow(
      "invalid workspace list",
    );
    await expect(fetchWorkspaces(async () => json(200, { tickets: [] }))).rejects.toThrow("invalid workspace list");
  });
});
