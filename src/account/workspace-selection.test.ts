import { describe, expect, it } from "vitest";
import {
  currentWorkspace,
  formatWorkspaceList,
  parseWorkspaceList,
  registrationWorkspaceId,
  resolveWorkspace,
  selectedOrgWorkspace,
  workspaceConfigFor,
  workspaceStatusLabel,
  type WorkspaceEntry,
} from "./workspace-selection.js";

const UID = "user_1";
const PERSONAL: WorkspaceEntry = { id: `u_${UID}`, kind: "personal", name: "Personal" };
const ACME: WorkspaceEntry = { id: "org_acme", kind: "org", name: "Acme" };
const ACME_EU: WorkspaceEntry = { id: "org_acme_eu", kind: "org", name: "acme" };
const ZETA: WorkspaceEntry = { id: "org_zeta", kind: "org", name: "Zeta Labs" };
const ENTRIES = [PERSONAL, ACME, ACME_EU, ZETA];

describe("resolveWorkspace", () => {
  it("resolves personal, an exact id and a unique name (any case)", () => {
    expect(resolveWorkspace("personal", ENTRIES)).toEqual({ ok: true, workspace: PERSONAL });
    expect(resolveWorkspace("  PERSONAL ", ENTRIES)).toEqual({ ok: true, workspace: PERSONAL });
    expect(resolveWorkspace("org_acme", ENTRIES)).toEqual({ ok: true, workspace: ACME });
    expect(resolveWorkspace("zeta labs", ENTRIES)).toEqual({ ok: true, workspace: ZETA });
    expect(resolveWorkspace(PERSONAL.id, ENTRIES)).toEqual({ ok: true, workspace: PERSONAL });
  });

  it("prefers an exact id over a name", () => {
    const tricky: WorkspaceEntry = { id: "org_x", kind: "org", name: "org_acme" };
    expect(resolveWorkspace("org_acme", [...ENTRIES, tricky])).toEqual({ ok: true, workspace: ACME });
  });

  it("rejects an ambiguous name and lists the ids to choose from", () => {
    const res = resolveWorkspace("ACME", ENTRIES);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('"ACME" matches 2 workspaces');
    expect(res.error).toContain("Acme (org_acme)");
    expect(res.error).toContain("acme (org_acme_eu)");
    expect(res.error).toContain("flaio workspace use org_acme");
  });

  it("rejects an unknown workspace and points at `flaio workspace list`", () => {
    const res = resolveWorkspace("org_other", ENTRIES);
    expect(res).toEqual({
      ok: false,
      error: 'Unknown workspace "org_other". Run `flaio workspace list` to see the workspaces you belong to.',
    });
  });

  it("rejects an empty query, and personal when the server listed none", () => {
    expect(resolveWorkspace("  ", ENTRIES).ok).toBe(false);
    expect(resolveWorkspace("personal", [ACME]).ok).toBe(false);
  });
});

describe("parseWorkspaceList", () => {
  it("keeps valid entries and drops ids that do not match their kind", () => {
    const body = {
      workspaces: [
        PERSONAL,
        ACME,
        { id: "u_someone", kind: "org", name: "Spoofed personal" },
        { id: "org_y", kind: "personal", name: "Not personal" },
        { id: "org_blank", kind: "org", name: "  " },
      ],
    };
    expect(parseWorkspaceList(body)).toEqual([PERSONAL, ACME, { id: "org_blank", kind: "org", name: "org_blank" }]);
  });

  it.each([null, {}, { workspaces: "nope" }, { workspaces: [{ id: 1, kind: "org", name: "x" }] }])(
    "throws on a malformed body %#",
    (body) => {
      expect(() => parseWorkspaceList(body)).toThrow("invalid workspace list");
    },
  );
});

describe("stored choice", () => {
  it("stores nothing for personal and the org with its account otherwise", () => {
    expect(workspaceConfigFor(PERSONAL, UID)).toEqual({});
    expect(workspaceConfigFor(ACME, UID)).toEqual({ id: "org_acme", name: "Acme", uid: UID });
  });

  it("applies the choice only to the account that made it", () => {
    const config = { id: "org_acme", name: "Acme", uid: UID };
    expect(selectedOrgWorkspace(config, UID)).toEqual({ id: "org_acme", name: "Acme" });
    expect(selectedOrgWorkspace(config, "user_2")).toBeNull();
    expect(selectedOrgWorkspace(config, null)).toBeNull();
    expect(registrationWorkspaceId(config, UID)).toBe("org_acme");
    expect(registrationWorkspaceId(config, "user_2")).toBeUndefined();
    expect(registrationWorkspaceId({}, UID)).toBeUndefined();
  });

  it("reports the current workspace: org, personal, or none when signed out", () => {
    expect(currentWorkspace({ id: "org_acme", name: "Acme", uid: UID }, UID)).toEqual(ACME);
    expect(currentWorkspace({}, UID)).toEqual(PERSONAL);
    expect(currentWorkspace({ id: "org_acme", name: "Acme", uid: UID }, "user_2")).toEqual({
      id: "u_user_2",
      kind: "personal",
      name: "Personal",
    });
    expect(currentWorkspace({}, null)).toBeNull();
  });
});

describe("display", () => {
  it("labels the status bar with the workspace name, truncated", () => {
    expect(workspaceStatusLabel({}, UID)).toBe("Personal");
    expect(workspaceStatusLabel({ id: "org_acme", name: "Acme", uid: UID }, UID)).toBe("Acme");
    expect(workspaceStatusLabel({ id: "org_l", name: "A very long organisation name", uid: UID }, UID, 10)).toBe(
      "A very lo…",
    );
    expect(workspaceStatusLabel({}, null)).toBeNull();
  });

  it("marks the current workspace in the list", () => {
    const text = formatWorkspaceList([PERSONAL, ACME], "org_acme");
    const lines = text.trimEnd().split("\n");
    expect(lines[0]).toMatch(/ID\s+KIND\s+NAME/);
    expect(lines[1]).toMatch(/^ {2}u_user_1\s+personal\s+Personal$/);
    expect(lines[2]).toMatch(/^\* org_acme\s+org\s+Acme$/);
  });
});
