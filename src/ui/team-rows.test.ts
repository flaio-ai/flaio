import { describe, expect, it } from "vitest";
import { must } from "../relay/team/team-fixtures.js";
import type { SessionState } from "../store/app-store.js";
import { attention, teamSession } from "../relay/team/team-fixtures.js";
import { buildLiveGroups } from "./team-rows.js";
import { buildNeedsYou } from "../relay/team/needs-you.js";
import { buildTeamView, visibleWindow } from "./team-view-model.js";
import { stripAnsi } from "../strip-ansi.js";

const local = (id: string, patch: Partial<SessionState> = {}): SessionState => ({
  id,
  driverName: "claude",
  displayName: "Claude Code",
  cwd: "/me/flaio",
  status: "running",
  ...patch,
});

const plan = {
  steps: [
    { id: "session-2", title: "Add login form", status: "running" as const, childSessionId: "session-2" },
    { id: "old", title: "Write docs", status: "done" as const },
  ],
  updatedAt: 1,
};

describe("buildLiveGroups", () => {
  it("puts you first, then teammates by name, each orchestrator with its children and steps", () => {
    const groups = buildLiveGroups({
      local: [local("session-1", { isOrchestrator: true, cwd: "/me/.flaio/orchestrator" }), local("session-3", { cwd: "/me/site" }), local("session-2", { parentSessionId: "session-1" })],
      localAttention: { "session-2": [attention("r")] },
      localPlan: { sessionId: "session-1", plan },
      team: [
        teamSession("z1", { ownerUid: "u-zed", ownerName: "Zed" }),
        teamSession("o1", { kind: "orchestrator", plan: { steps: [{ id: "a", title: "Fix CI", status: "blocked", childSessionId: "c1" }], updatedAt: 1 } }),
        teamSession("c1", { kind: "worker", parentSessionId: "o1", cwd: "/home/ana/api" }),
        teamSession("session-1", { ownerUid: "u-me" }),
        teamSession("laptop", { ownerUid: "u-me", cwd: "/laptop/blog" }),
      ],
      myUid: "u-me",
    });
    expect(groups.map((g) => g.name)).toEqual(["You", "Ana Ruiz", "Zed"]);
    const you = must(groups[0]).rows;
    expect(you.map((r) => `${r.role}:${r.label}`)).toEqual(["orchestrator:Orchestrator", "child:flaio", "plain:site", "plain:blog"]);
    expect(you[1]).toMatchObject({ stepTitle: "Add login form", needs: 1, local: true });
    expect(you[3]).toMatchObject({ local: false });
    const ana = must(groups[1]).rows;
    expect(ana.map((r) => `${r.role}:${r.label}`)).toEqual(["orchestrator:Orchestrator", "child:api"]);
    expect(ana[1]).toMatchObject({ stepTitle: "Fix CI" });
  });
});

describe("buildLiveGroups boundaries", () => {
  it("returns only an empty You group with no sessions anywhere", () => {
    const groups = buildLiveGroups({ local: [], localAttention: {}, localPlan: null, team: [], myUid: null });
    expect(groups).toEqual([{ key: "you", name: "You", you: true, rows: [] }]);
  });

  it("groups owners without a uid by name and keeps orphaned children as plain rows", () => {
    const groups = buildLiveGroups({
      local: [],
      localAttention: {},
      localPlan: null,
      team: [
        teamSession("a", { ownerUid: null, ownerName: "Kim" }),
        teamSession("b", { ownerUid: null, ownerName: "Kim", parentSessionId: "gone" }),
        teamSession("c", { ownerUid: null, ownerName: "Al" }),
      ],
      myUid: null,
    });
    expect(groups.map((g) => `${g.key}:${g.rows.map((r) => `${r.role}:${r.sessionId}`).join(",")}`)).toEqual([
      "you:",
      "unknown:Al:plain:c",
      "unknown:Kim:plain:a,plain:b",
    ]);
  });
});

describe("buildTeamView", () => {
  it("lists needs, who answered, and live rows with the plan, and tracks the selection", () => {
    const team = [teamSession("t1", { attention: [attention("q", { text: "Ship now?", options: ["Yes", "No"], createdAt: 0 })] })];
    const needs = buildNeedsYou({ local: [], team, myUid: "u-me" });
    const groups = buildLiveGroups({ local: [local("session-1", { isOrchestrator: true }), local("session-2", { parentSessionId: "session-1" })], localAttention: {}, localPlan: { sessionId: "session-1", plan }, team, myUid: "u-me" });
    const model = buildTeamView({
      needs,
      answered: [{ key: "k", sessionLabel: "flaio", owner: "you", question: "Which DB?", answer: "SQLite", by: "Ana Ruiz", at: 0 }],
      pending: {},
      groups,
      selected: 0,
      width: 100,
      now: 5 * 60_000,
    });
    const text = model.lines.map((l) => stripAnsi(l.text));
    expect(text.every((l) => l.length === 100)).toBe(true);
    expect(text.join("\n")).toContain("? Ship now?");
    expect(text.join("\n")).toContain("1 Yes   2 No   r reply");
    expect(text.join("\n")).toContain('✓ "SQLite" by Ana Ruiz · Which DB?');
    expect(text.join("\n")).toMatch(/◎ Orchestrator\s+▰▰▰▰▱▱▱▱ 1\/2 done/);
    expect(text.join("\n")).toContain("↳ flaio");
    expect(text.join("\n")).toContain("✓ Write docs  closed");
    expect(model.selectables.map((s) => s.kind)).toEqual(["need", "session", "session", "session"]);
    expect(model.selectedLine).toBe(1);
  });

  it("shows empty states", () => {
    const model = buildTeamView({ needs: [], answered: [], pending: {}, groups: [{ key: "you", name: "You", you: true, rows: [] }], selected: 0, width: 80, now: 0 });
    const text = model.lines.map((l) => stripAnsi(l.text)).join("\n");
    expect(text).toContain("Nothing needs you right now.");
    expect(text).toContain("No live sessions in this workspace.");
    // one empty state, not also an empty "You" group
    expect(text).not.toContain("You · 0 sessions");
  });

  it("shows an answer in flight and a refused one", () => {
    const team = [teamSession("t1", { attention: [attention("q")] })];
    const needs = buildNeedsYou({ local: [], team, myUid: null });
    const failed = buildTeamView({ needs, answered: [], pending: { [must(needs[0]).key]: { state: "failed", error: "the owner's CLI is offline" } }, groups: [], selected: 5, width: 80, now: 0 });
    expect(failed.lines.map((l) => stripAnsi(l.text)).join("\n")).toContain("the owner's CLI is offline");
  });

  it("keeps the first line in view when the selection is out of range", () => {
    const model = buildTeamView({ needs: [], answered: [], pending: {}, groups: [], selected: 7, width: 40, now: 0 });
    expect(model.selectedLine).toBe(0);
    expect(model.selectables).toEqual([]);
    expect(model.lines.every((l) => l.select === undefined)).toBe(true);
  });

  it("numbers session rows after the needs and skips empty teammates", () => {
    const team = [teamSession("t1", { attention: [attention("q")] }), teamSession("t2", { ownerUid: "u-zed", ownerName: "Zed" })];
    const needs = buildNeedsYou({ local: [], team, myUid: null });
    const groups = [...buildLiveGroups({ local: [], localAttention: {}, localPlan: null, team, myUid: null }), { key: "nobody", name: "Nobody", you: false, rows: [] }];
    const model = buildTeamView({ needs, answered: [], pending: {}, groups, selected: 2, width: 80, now: 0 });
    const text = model.lines.map((l) => stripAnsi(l.text));
    expect(model.lines.map((l) => l.select).filter((i) => i !== undefined)).toEqual([0, 1, 2]);
    expect(stripAnsi(must(model.lines[model.selectedLine]).text)).toContain("›");
    expect(text.join("\n")).not.toContain("Nobody");
  });

  it("windows long lists around the selection", () => {
    expect(visibleWindow(10, 3, 20)).toEqual([0, 10]);
    expect(visibleWindow(100, 90, 20)).toEqual([80, 100]);
    expect(visibleWindow(100, 50, 21)).toEqual([43, 64]);
  });
});
