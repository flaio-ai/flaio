import { describe, expect, it, vi } from "vitest";
import type { WorkspaceConfig } from "../config/config.js";
import { runWorkspaceCurrent, runWorkspaceList, runWorkspaceUse, type WorkspaceCommandDeps } from "./workspace-commands.js";
import type { WorkspaceEntry } from "./workspace-selection.js";

const UID = "user_1";
const LIST: WorkspaceEntry[] = [
  { id: `u_${UID}`, kind: "personal", name: "Personal" },
  { id: "org_acme", kind: "org", name: "Acme" },
  { id: "org_acme2", kind: "org", name: "Acme" },
  { id: "org_zeta", kind: "org", name: "Zeta" },
];

function deps(patch: Partial<WorkspaceCommandDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const saved: WorkspaceConfig[] = [];
  const d: WorkspaceCommandDeps = {
    uid: UID,
    config: {},
    fetchWorkspaces: vi.fn(async () => LIST),
    saveWorkspace: (ws) => saved.push(ws),
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    ...patch,
  };
  return { d, out, err, saved };
}

describe("flaio workspace use", () => {
  it("stores an org chosen by unique name", async () => {
    const { d, out, saved } = deps();
    expect(await runWorkspaceUse(d, "zeta")).toBe(0);
    expect(saved).toEqual([{ id: "org_zeta", name: "Zeta", uid: UID }]);
    expect(out.join("")).toContain("Now using workspace: Zeta (org_zeta)");
  });

  it("stores an org chosen by id", async () => {
    const { d, saved } = deps();
    expect(await runWorkspaceUse(d, "org_acme2")).toBe(0);
    expect(saved).toEqual([{ id: "org_acme2", name: "Acme", uid: UID }]);
  });

  it("switches to personal without asking the relay", async () => {
    const fetchWorkspaces = vi.fn(async (): Promise<WorkspaceEntry[]> => {
      throw new Error("offline");
    });
    const { d, saved } = deps({ config: { id: "org_zeta", name: "Zeta", uid: UID }, fetchWorkspaces });
    expect(await runWorkspaceUse(d, "Personal")).toBe(0);
    expect(saved).toEqual([{}]);
    expect(fetchWorkspaces).not.toHaveBeenCalled();
  });

  it("rejects an unknown workspace and keeps the current one", async () => {
    const { d, err, saved } = deps();
    expect(await runWorkspaceUse(d, "org_not_mine")).toBe(1);
    expect(saved).toEqual([]);
    expect(err.join("")).toContain('Unknown workspace "org_not_mine"');
  });

  it("rejects an ambiguous name with the ids to choose from", async () => {
    const { d, err, saved } = deps();
    expect(await runWorkspaceUse(d, "acme")).toBe(1);
    expect(saved).toEqual([]);
    expect(err.join("")).toContain("matches 2 workspaces");
    expect(err.join("")).toContain("Acme (org_acme2)");
  });

  it("keeps the current workspace when the list cannot be loaded", async () => {
    const { d, err, saved } = deps({
      fetchWorkspaces: async () => {
        throw new Error("Could not reach the Flaio relay to list workspaces: ECONNREFUSED");
      },
    });
    expect(await runWorkspaceUse(d, "zeta")).toBe(1);
    expect(saved).toEqual([]);
    expect(err.join("")).toContain("ECONNREFUSED");
    expect(err.join("")).toContain("The workspace was not changed.");
  });

  it("requires a sign-in", async () => {
    const { d, err, saved } = deps({ uid: null });
    expect(await runWorkspaceUse(d, "personal")).toBe(1);
    expect(saved).toEqual([]);
    expect(err.join("")).toContain("flaio login");
  });
});

describe("flaio workspace list", () => {
  it("prints personal and the orgs, marking the current one", async () => {
    const { d, out } = deps({ config: { id: "org_zeta", name: "Zeta", uid: UID } });
    expect(await runWorkspaceList(d)).toBe(0);
    const text = out.join("");
    expect(text).toMatch(/ {2}u_user_1\s+personal\s+Personal/);
    expect(text).toMatch(/\* org_zeta\s+org\s+Zeta/);
  });

  it("prints JSON with the current flag", async () => {
    const { d, out } = deps();
    expect(await runWorkspaceList(d, { json: true })).toBe(0);
    const parsed = JSON.parse(out.join("")) as { id: string; current: boolean }[];
    expect(parsed.filter((w) => w.current).map((w) => w.id)).toEqual(["u_user_1"]);
  });

  it("warns when the stored org is no longer listed", async () => {
    const { d, out } = deps({ config: { id: "org_gone", name: "Gone", uid: UID } });
    expect(await runWorkspaceList(d)).toBe(0);
    expect(out.join("")).toContain("org_gone is no longer one of yours");
  });

  it("fails with the lookup error", async () => {
    const { d, err } = deps({
      fetchWorkspaces: async () => {
        throw new Error("Failed to list workspaces: Token expired");
      },
    });
    expect(await runWorkspaceList(d)).toBe(1);
    expect(err.join("")).toContain("Token expired");
  });
});

describe("flaio workspace current", () => {
  it("shows personal by default and the stored org otherwise", () => {
    const a = deps();
    expect(runWorkspaceCurrent(a.d)).toBe(0);
    expect(a.out.join("")).toBe("Personal (u_user_1)\n");

    const b = deps({ config: { id: "org_zeta", name: "Zeta", uid: UID } });
    expect(runWorkspaceCurrent(b.d, { json: true })).toBe(0);
    expect(JSON.parse(b.out.join(""))).toEqual({ id: "org_zeta", kind: "org", name: "Zeta" });
  });

  it("fails when signed out", () => {
    const { d, err } = deps({ uid: null });
    expect(runWorkspaceCurrent(d)).toBe(1);
    expect(err.join("")).toContain("flaio login");
  });
});
