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

  it("always keeps Flaio's state and credential stores unreadable", () => {
    const noPush = ticketAgentPermissions(implement);
    expect(noPush.deny).toEqual(expect.arrayContaining(["Read(~/.config/flaio/**)", "Read(~/.ssh/**)"]));
    expect(noPush.deny).not.toContain("Bash(git push:*)");
  });

  describe("pushing", () => {
    const ruleMatches = (rule: string, command: string): boolean => {
      const body = /^Bash\((.*)\)$/.exec(rule)?.[1] ?? "";
      const pattern = body.endsWith(":*") ? `${escape(body.slice(0, -2))}.*` : escape(body).replaceAll("\\*", ".*");
      return new RegExp(`^${pattern}$`).test(command);
    };
    const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const perms = ticketAgentPermissions(implement, { flaioPushes: true, branchName: "ticket/t1" });
    const denied = (command: string) => perms.deny.some((rule) => ruleMatches(rule, command));
    const allowed = (command: string) => !denied(command) && perms.allow.some((rule) => ruleMatches(rule, command));

    it("lets the agent push its own branch and open a pull request", () => {
      expect(allowed("git push -u origin ticket/t1")).toBe(true);
      expect(allowed("git push origin ticket/t1")).toBe(true);
      expect(allowed("git push --set-upstream origin ticket/t1")).toBe(true);
      expect(allowed('gh pr create --base main --title "Fix login" --body-file pr.md')).toBe(true);
    });

    it("does not pre-allow pushing any other branch or deleting one", () => {
      expect(allowed("git push -u origin ticket/t10")).toBe(false);
      expect(allowed("git push origin :ticket/t1")).toBe(false);
      expect(allowed("git push origin agent/other")).toBe(false);
    });

    it("never ends a deny rule in the legacy prefix form, which would deny every push", () => {
      expect(perms.deny.filter((rule) => rule.startsWith("Bash(git push") && rule.endsWith(":*)"))).toEqual([]);
      expect(denied("git push -u origin ticket/t1")).toBe(false);
    });

    it("denies force pushes, deletes and pushes to main or master, even with the own branch named", () => {
      [
        "git push --force origin ticket/t1",
        "git push -f origin ticket/t1",
        "git push origin ticket/t1 --force",
        "git push origin ticket/t1 --force-with-lease",
        "git push origin +ticket/t1",
        "git push --mirror origin",
        "git push origin --delete ticket/t1",
        "git push origin -d ticket/t1",
        "git push origin main",
        "git push -u origin master",
        "git push origin ticket/t1:main",
        "git push origin HEAD:refs/heads/main",
        "git push origin main --tags",
      ].forEach((command) => expect([command, denied(command)]).toEqual([command, true]));
    });

    it("keeps branch names that only contain main pushable", () => {
      const domain = ticketAgentPermissions(implement, { flaioPushes: true, branchName: "agent/domain-mainline" });
      const domainDenied = domain.deny.some((rule) => ruleMatches(rule, "git push -u origin agent/domain-mainline"));
      expect(domainDenied).toBe(false);
    });

    it("denies merging, marking ready and rebasing a pull request", () => {
      expect(denied("gh pr merge 12 --squash")).toBe(true);
      expect(denied("gh pr ready 12")).toBe(true);
      expect(denied("gh pr edit 12 --base develop")).toBe(true);
    });

    it("grants no push when Flaio does not push, for plan jobs, or for main itself", () => {
      expect(ticketAgentPermissions(implement, { branchName: "ticket/t1" }).allow.some((r) => r.includes("push"))).toBe(false);
      const plan = { kind: "plan", permissionMode: "plan" } as const;
      expect(ticketAgentPermissions(plan, { flaioPushes: true, branchName: "ticket/t1" }).allow.some((r) => r.includes("push"))).toBe(false);
      expect(ticketAgentPermissions(implement, { flaioPushes: true, branchName: "main" }).allow.some((r) => r.includes("push"))).toBe(false);
    });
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

  it("tells a code-changing job to commit, that Flaio pushes, and what it may never do", () => {
    for (const kind of ["implement", "review_fixes", "ci_fix"] as const) {
      const prompt = buildJobPrompt({ kind, prompt: "Fix it, then push to the same branch." }, { ...opts, flaioPushes: true });
      expect(prompt).toContain("commit");
      expect(prompt).toContain(FLAIO_PUSHES_NOTE);
    }
  });

  it("says nothing about pushing when Flaio does not push, and never in plan phases", () => {
    expect(buildJobPrompt({ kind: "implement", prompt: null }, opts)).not.toContain(FLAIO_PUSHES_NOTE);
    expect(buildJobPrompt({ kind: "plan", prompt: null }, { ...opts, flaioPushes: true })).not.toContain(FLAIO_PUSHES_NOTE);
  });
});
