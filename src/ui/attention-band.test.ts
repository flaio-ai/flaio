import { describe, expect, it } from "vitest";
import type { AgentActivity, SessionAgentActivity } from "../contracts/agent-activity.js";
import type { SessionState } from "../store/app-store.js";
import { stripAnsi } from "../strip-ansi.js";
import { attentionBandLine, needsYouItems, workingItems } from "./attention-band.js";

const session = (id: string, patch: Partial<SessionState> = {}): SessionState => ({
  id,
  driverName: "claude",
  displayName: "Claude Code",
  cwd: `/work/${id}`,
  status: "waiting_input",
  ...patch,
});

const agent = (id: string, patch: Partial<AgentActivity> = {}): AgentActivity => ({
  id,
  parentSessionId: "app",
  type: "Explore",
  state: "working",
  calls: 1,
  errors: 0,
  lastTool: "Read",
  lastSubject: null,
  lastIo: "read",
  startedAt: 0,
  endedAt: null,
  lastEventAt: 0,
  pulseUntil: null,
  recentCalls: [],
  ...patch,
});

const activityOf = (sessionId: string, agents: AgentActivity[]): Record<string, SessionAgentActivity> => ({
  [sessionId]: Object.fromEntries(agents.map((a) => [a.id, a])),
});

describe("needsYouItems", () => {
  it("lists permission prompts, questions and blocked subagents, numbered like the sidebar", () => {
    const sessions = [
      session("app", { status: "waiting_permission", currentTool: "Bash" }),
      session("api", { detailedStatus: { state: "waiting_input", detail: "ask_question" } }),
      session("web", { status: "running" }),
    ];
    const activity = activityOf("web", [agent("x", { state: "blocked", type: "general-purpose" }), agent("y")]);
    expect(needsYouItems(sessions, activity)).toEqual([
      "1 app permission: Bash",
      "2 api question",
      "3 web/general-purpose permission",
    ]);
  });

  it("names an untyped blocked subagent n/a and ignores a session merely waiting at its prompt", () => {
    const sessions = [session("app", { detailedStatus: { state: "waiting_input", detail: "prompt" } })];
    expect(needsYouItems(sessions, activityOf("app", [agent("x", { state: "blocked", type: null })]))).toEqual(["1 app/n/a permission"]);
    expect(needsYouItems(sessions, {})).toEqual([]);
  });

  it("lists a subagent's permission prompt once, not again as the parent tab's prompt", () => {
    const sessions = [session("app", { status: "waiting_permission", currentTool: "Bash" })];
    const activity = activityOf("app", [agent("x", { state: "blocked" }), agent("y")]);
    expect(needsYouItems(sessions, activity)).toEqual(["1 app/Explore permission"]);
  });

  it("still lists the tab's own prompt when only a working subagent runs beside it", () => {
    const sessions = [session("app", { status: "waiting_permission", currentTool: "Bash" })];
    expect(needsYouItems(sessions, activityOf("app", [agent("y")]))).toEqual(["1 app permission: Bash"]);
  });
});

describe("workingItems", () => {
  it("lists running sessions and sessions whose subagents work, with the working count", () => {
    const sessions = [session("app", { status: "running" }), session("api"), session("web")];
    const activity = {
      ...activityOf("app", [agent("a"), agent("b"), agent("c", { state: "done" })]),
      ...activityOf("api", [agent("d")]),
    };
    expect(workingItems(sessions, activity)).toEqual(["1 app +2 agents", "2 api +1 agent"]);
  });
});

describe("attentionBandLine", () => {
  it("puts Needs you before Working on one line of the given width", () => {
    const sessions = [session("app", { status: "running" }), session("api", { status: "waiting_permission" })];
    const line = attentionBandLine(sessions, activityOf("app", [agent("a")]), 80);
    const text = stripAnsi(line ?? "");
    expect(text).toMatch(/^ Needs you 2 api permission {3}Working 1 app \+1 agent\s*$/);
    expect(text.length).toBe(80);
  });

  it("shows only the section that has items, and nothing when all is quiet", () => {
    expect(stripAnsi(attentionBandLine([session("app", { status: "running" })], {}, 40) ?? "")).toMatch(/^ Working 1 app\s*$/);
    expect(attentionBandLine([session("app")], {}, 40)).toBeNull();
    expect(attentionBandLine([], {}, 40)).toBeNull();
  });

  it("cuts a long band to the width", () => {
    const sessions = Array.from({ length: 8 }, (_, i) => session(`repo-${i}`, { status: "running" }));
    const text = stripAnsi(attentionBandLine(sessions, {}, 40) ?? "");
    expect(text.length).toBe(40);
    expect(text).toContain("…");
  });
});
