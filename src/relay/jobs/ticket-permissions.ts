// ---------------------------------------------------------------------------
// Permission rules for ticket job agents (Claude Code `permissions.allow` /
// `permissions.deny`, written into the job's --settings file).
//
// A ticket agent runs interactively in the job's permission mode. Without
// rules every Flaio MCP call, every read outside the worktree and every git
// command raises a prompt, and a job nobody answers goes `stuck` after the
// idle timeout. The allow-list covers only what every ticket job needs:
//
//   - the Flaio MCP tools of the ticket loop (get_ticket_context …
//     complete_phase). Other tools of the ticket toolset are not pre-allowed
//     here: they keep the agent's normal permission prompt, with one
//     exceptions: search_team_memory and cite_team_memory, when this Flaio
//     offers them to the agent. Search only reads notes a human approved; a
//     citation records ids of notes the session already has plus one capped
//     sentence, visible to the same workspace members who can watch the
//     session. propose_memory sends agent-written text that other agents
//     will read and stays on the normal prompt;
//   - read / search tools (Flaio's own state and credential stores stay denied);
//   - git commands that only read, and for code-changing jobs `git add` /
//     `git commit`.
//
// Deliberately not allowed (they still prompt): any other shell command
// (tests, builds, package managers), network tools, and editing outside what
// the permission mode grants. When Flaio pushes the branch itself, the agent
// may also push that branch (and only it). Opening a pull request stays on the
// prompt: the platform opens the ticket's own. Force pushes, pushes to main /
// master, refspec pushes and deletes, merges, marking a PR ready, retargeting
// one and `gh api` are denied for every ticket job.
//
// Pull request jobs do not use this file (see prAgentPermissions).
// ---------------------------------------------------------------------------

import type { AgentPermissionMode, JobKind } from "../../contracts/agent-loop.js";
import { FLAIO_MCP_CORE_TOOLS, FLAIO_MCP_TOOLSETS, type FlaioMcpToolName } from "../../contracts/mcp-tools.js";
import { isPlanKind } from "./job-prompts.js";
import { mcpToolName, SECRET_PATH_DENY } from "./pr-job-prompts.js";

const READ_TOOLS = ["Read", "Glob", "Grep"];

/**
 * The ticket loop tools: the tools of the ticket toolset that src/mcp handles
 * itself. Tools added to the toolset by other modules (team memory) are left
 * out, so adding a tool to the toolset never pre-allows it by accident.
 */
export const TICKET_LOOP_TOOLS: readonly FlaioMcpToolName[] = FLAIO_MCP_TOOLSETS.ticket.filter((tool) =>
  (FLAIO_MCP_CORE_TOOLS as readonly FlaioMcpToolName[]).includes(tool),
);

/** git subcommands that only read the repository. */
const GIT_READ_COMMANDS = ["status", "diff", "log", "show", "blame", "ls-files", "rev-parse", "branch --show-current"];
/** git subcommands a code-changing job needs to record its work. */
const GIT_COMMIT_COMMANDS = ["add", "commit"];
const PROTECTED_BRANCHES = ["main", "master"];

const PROTECTED_BRANCH_PUSH_DENY = PROTECTED_BRANCHES.flatMap((branch) => [
  `Bash(git push * ${branch})`,
  `Bash(git push * ${branch} *)`,
  `Bash(git push *refs/heads/${branch})`,
  `Bash(git push *refs/heads/${branch} *)`,
  `Bash(git push *${branch}'*)`,
  `Bash(git push *${branch}"*)`,
]);

const FORCE_FLAG_COMBINATIONS = ["uf", "fu", "vf", "fv", "qf", "fq", "nf", "fn"];

const DESTRUCTIVE_PUSH_DENY = [
  ...["--force", "-f", "--mirror", "--delete", "--all", "--prune", "--tags"].flatMap((flag) => [
    `Bash(git push ${flag}*)`,
    `Bash(git push * ${flag}*)`,
  ]),
  ...FORCE_FLAG_COMBINATIONS.flatMap((flags) => [`Bash(git push -${flags}*)`, `Bash(git push * -${flags}*)`]),
  "Bash(git push -d *)",
  "Bash(git push * -d *)",
  "Bash(git push * -d)",
  "Bash(git push * +*)",
  "Bash(git push *:**)",
];

const GIT_GLOBAL_OPTION_PUSH_DENY = ["Bash(git -C * push*)", "Bash(git -c * push*)", "Bash(git --git-dir* push*)"];

const PR_STATE_DENY = [
  "Bash(gh pr merge*)",
  "Bash(gh pr ready*)",
  "Bash(gh pr edit*--base*)",
  "Bash(gh pr edit*-B *)",
  "Bash(gh api*)",
];

/**
 * The mark that makes a key-named branch Flaio's (../branch-marks.ts) decides
 * what Flaio pushes and deletes, so a ticket agent may not write it: neither
 * with `git config` nor by pointing the output of a pre-allowed read command
 * at .git/config.
 */
const BRANCH_MARK_DENY = [
  "Bash(git config *flaio*)",
  "Bash(git * config *flaio*)",
  ...["diff", "log", "show"].flatMap((command) => [`Bash(git ${command} --output*)`, `Bash(git ${command} * --output*)`]),
];

const TICKET_AGENT_DENY: readonly string[] = [
  ...BRANCH_MARK_DENY,
  ...DESTRUCTIVE_PUSH_DENY,
  ...PROTECTED_BRANCH_PUSH_DENY,
  ...GIT_GLOBAL_OPTION_PUSH_DENY,
  ...PR_STATE_DENY,
];

const ownBranchPushAllow = (branchName: string | null | undefined): string[] =>
  branchName && !PROTECTED_BRANCHES.includes(branchName)
    ? [
        `Bash(git push origin ${branchName})`,
        `Bash(git push -u origin ${branchName})`,
        `Bash(git push --set-upstream origin ${branchName})`,
      ]
    : [];

/**
 * Tools of the ticket toolset from outside the ticket loop that a ticket
 * agent may call without a prompt, when it is offered them: they only read
 * (search_team_memory), only record what the session used
 * (cite_team_memory; a prompt per citation would mean no citations) or ask one
 * question and return reference text (ask_product).
 */
export const TICKET_READ_ONLY_EXTENSION_TOOLS: readonly FlaioMcpToolName[] = ["search_team_memory", "cite_team_memory", "ask_product"];

function bashRule(command: string): string {
  return `Bash(git ${command}:*)`;
}

export interface TicketAgentPermissions {
  allow: string[];
  deny: string[];
}

/** True for jobs whose agent changes code (and therefore commits). */
export function isCodeChangingJob(job: { kind: JobKind; permissionMode: AgentPermissionMode }): boolean {
  if (isPlanKind(job.kind)) return false;
  // answer_resume continues the phase that asked: read-only when that was a plan phase.
  return job.permissionMode !== "plan";
}

/** Permission rules for the agent of a ticket job. */
export function ticketAgentPermissions(
  job: { kind: JobKind; permissionMode: AgentPermissionMode },
  opts: {
    flaioPushes?: boolean;
    branchName?: string | null;
    /**
     * The tools this Flaio offers the job's agent (servableTools("ticket")).
     * Unknown (a runner without the registry, tests): the ticket loop tools only.
     */
    offeredTools?: readonly FlaioMcpToolName[];
  } = {},
): TicketAgentPermissions {
  const offered = opts.offeredTools ?? [];
  const readOnlyExtras = TICKET_READ_ONLY_EXTENSION_TOOLS.filter(
    (tool) => offered.includes(tool) && FLAIO_MCP_TOOLSETS.ticket.includes(tool),
  );
  const mcp = [...TICKET_LOOP_TOOLS, ...readOnlyExtras].map(mcpToolName);
  const codeChanging = isCodeChangingJob(job);
  const git = [...GIT_READ_COMMANDS, ...(codeChanging ? GIT_COMMIT_COMMANDS : [])].map(bashRule);
  const push = opts.flaioPushes && codeChanging ? ownBranchPushAllow(opts.branchName) : [];
  return {
    allow: [...mcp, ...READ_TOOLS, ...git, ...push],
    deny: [...SECRET_PATH_DENY, ...TICKET_AGENT_DENY],
  };
}
