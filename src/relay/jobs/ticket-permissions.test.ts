import { describe, expect, it } from "vitest";
import { buildAgentSettingsJson } from "../../mcp/spawn-config.js";
import { buildJobPrompt, FLAIO_PUSHES_NOTE } from "./job-prompts.js";
import { prAgentPermissions } from "./pr-job-prompts.js";
import { isCodeChangingJob, ticketAgentPermissions, TICKET_LOOP_TOOLS } from "./ticket-permissions.js";

describe("ticketAgentPermissions", () => {
  const implement = { kind: "implement", permissionMode: "acceptEdits" } as const;

  it("allows the ticket MCP tools, read / search tools and git read + commit commands", () => {
    const perms = ticketAgentPermissions(implement, { flaioPushes: true });
    expect([...TICKET_LOOP_TOOLS]).toEqual([
      "get_ticket_context",
      "submit_plan",
      "ask_question",
      "record_decision",
      "report_progress",
      "complete_phase",
    ]);
    for (const tool of TICKET_LOOP_TOOLS) expect(perms.allow).toContain(`mcp__flaio__${tool}`);
    // Tools other modules add to the ticket toolset keep the normal permission prompt.
    expect(perms.allow.filter((rule) => rule.startsWith("mcp__flaio__"))).toHaveLength(TICKET_LOOP_TOOLS.length);
    expect(perms.allow).not.toContain("mcp__flaio__propose_memory");
    expect(perms.allow).not.toContain("mcp__flaio__search_team_memory");
    expect(perms.allow).not.toContain("mcp__flaio__submit_review");
    expect(perms.allow).toEqual(expect.arrayContaining(["Read", "Glob", "Grep"]));
    expect(perms.allow).toEqual(
      expect.arrayContaining(["Bash(git status:*)", "Bash(git diff:*)", "Bash(git log:*)", "Bash(git add:*)", "Bash(git commit:*)"]),
    );
  });

  it("pre-allows search_team_memory only when it is offered, and never propose_memory", () => {
    const offered = [...TICKET_LOOP_TOOLS, "search_team_memory", "propose_memory"] as const;
    const withMemory = ticketAgentPermissions(implement, { flaioPushes: true, offeredTools: offered });
    expect(withMemory.allow).toContain("mcp__flaio__search_team_memory");
    expect(withMemory.allow).not.toContain("mcp__flaio__propose_memory");
    for (const tool of TICKET_LOOP_TOOLS) expect(withMemory.allow).toContain(`mcp__flaio__${tool}`);

    // Team memory off, or a runner that cannot serve it (cloud runner): the tool is not offered, so not allowed.
    for (const opts of [{}, { offeredTools: [...TICKET_LOOP_TOOLS] }, { offeredTools: ["propose_memory"] as const }]) {
      const { allow } = ticketAgentPermissions(implement, opts);
      expect(allow.filter((rule) => rule.includes("memory"))).toEqual([]);
    }
    // Read-only jobs get it too: searching changes nothing.
    expect(ticketAgentPermissions({ kind: "plan", permissionMode: "plan" }, { offeredTools: offered }).allow).toContain(
      "mcp__flaio__search_team_memory",
    );
    // A tool from another toolset is never added, whatever the caller says is offered.
    const odd = ticketAgentPermissions(implement, { offeredTools: ["submit_review", "handoff_session", "start_session"] });
    expect(odd.allow.filter((rule) => rule.startsWith("mcp__flaio__"))).toHaveLength(TICKET_LOOP_TOOLS.length);
  });

  it("stays conservative: no blanket Bash, no network, no push, no history rewriting", () => {
    const { allow } = ticketAgentPermissions(implement, { flaioPushes: true });
    expect(allow).not.toContain("Bash");
    expect(allow.some((r) => /^(WebFetch|WebSearch|Task)/.test(r))).toBe(false);
    const bash = allow.filter((r) => r.startsWith("Bash("));
    expect(bash.every((r) => /^Bash\(git [a-z-]+( --show-current)?:\*\)$/.test(r))).toBe(true);
    expect(bash.some((r) => /git (push|fetch|pull|clone|remote|config|reset|rebase|checkout|clean|branch:)/.test(r))).toBe(false);
  });

  it("denies git push only when Flaio pushes, and always keeps Flaio's state and credential stores unreadable", () => {
    expect(ticketAgentPermissions(implement, { flaioPushes: true }).deny).toContain("Bash(git push:*)");
    const noPush = ticketAgentPermissions(implement);
    expect(noPush.deny).not.toContain("Bash(git push:*)");
    expect(noPush.deny).toEqual(expect.arrayContaining(["Read(~/.config/flaio/**)", "Read(~/.ssh/**)"]));
  });

  it("gives read-only jobs no commit commands", () => {
    const plan = { kind: "plan", permissionMode: "plan" } as const;
    const answerInPlan = { kind: "answer_resume", permissionMode: "plan" } as const;
    const answerInImplement = { kind: "answer_resume", permissionMode: "acceptEdits" } as const;
    expect(isCodeChangingJob(plan)).toBe(false);
    expect(isCodeChangingJob(answerInPlan)).toBe(false);
    expect(isCodeChangingJob(answerInImplement)).toBe(true);
    expect(isCodeChangingJob({ kind: "ci_fix", permissionMode: "acceptEdits" })).toBe(true);
    for (const job of [plan, answerInPlan]) {
      const { allow } = ticketAgentPermissions(job);
      expect(allow).toContain("Bash(git status:*)");
      expect(allow).not.toContain("Bash(git commit:*)");
      expect(allow).not.toContain("Bash(git add:*)");
    }
    expect(ticketAgentPermissions(answerInImplement).allow).toContain("Bash(git commit:*)");
  });

  it("is written into the agent settings file next to the Stop hook, and leaves PR job rules as they were", () => {
    const perms = ticketAgentPermissions(implement, { flaioPushes: true });
    const settings = buildAgentSettingsJson({ permissions: perms }) as { hooks?: unknown; permissions?: unknown };
    expect(settings.permissions).toEqual({ allow: perms.allow, deny: perms.deny });
    expect(settings.hooks).toBeDefined();
    expect(prAgentPermissions("pr_review").deny).toContain("Bash");
    expect(prAgentPermissions("pr_fix").allow.some((r) => r.startsWith("Bash"))).toBe(false);
  });
});

describe("buildJobPrompt: who pushes", () => {
  const opts = { ticketId: "t1", ticketTitle: "Fix login", resumed: false, freshAfterPrevious: false, hasMcp: true, branchName: "ticket/t1" };

  it("tells a code-changing job to commit and leave the push to Flaio", () => {
    for (const kind of ["implement", "review_fixes", "ci_fix"] as const) {
      const prompt = buildJobPrompt({ kind, prompt: "Fix it, then push to the same branch." }, { ...opts, flaioPushes: true });
      expect(prompt).toContain("commit");
      expect(prompt).toContain(FLAIO_PUSHES_NOTE);
    }
  });

  it("says nothing about pushing when Flaio does not push, and never in plan phases", () => {
    expect(buildJobPrompt({ kind: "implement", prompt: null }, opts)).not.toContain("do not push");
    expect(buildJobPrompt({ kind: "plan", prompt: null }, { ...opts, flaioPushes: true })).not.toContain("do not push");
  });
});
