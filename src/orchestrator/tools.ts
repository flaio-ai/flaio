// ---------------------------------------------------------------------------
// Handlers of the orchestrator tools (slice 2a): list_sessions, read_session,
// start_session, send_to_session, stop_session, notify_user.
//
// Safety rules enforced here, whatever the orchestrator was told or decided:
//   - only the pinned orchestrator session may call these tools;
//   - start_session works only inside `orchestrator.allowedDirs` (real paths),
//     with a cap on sessions it started that are still running; the session
//     of a ticket assigned from the board runs where its job says instead
//     (./board-tickets/start.ts), under the same cap;
//   - send_to_session never types into a session that is waiting for a
//     permission (or whose screen looks like an approval dialog), never into
//     the orchestrator itself, and strips control characters;
//   - stop_session never closes the orchestrator session;
//   - every call, refused or not, lands in the activity log.
// ---------------------------------------------------------------------------

import type { AgentStatus } from "../agents/drivers/base-driver.js";
import { isSafeAgentArg } from "../agents/drivers/base-driver.js";
import type { DetailedStatus } from "../agents/sideband/status-resolver.js";
import type { OrchestratorConfig } from "../config/config.js";
import { START_SESSION_PROMPT_MAX, type FlaioMcpExtensionToolName } from "../contracts/mcp-tools.js";
import { registerToolHandler, type ExtensionToolHandler, type ToolInput, type ToolResult } from "../mcp/tool-registry.js";
import type { ToolContext } from "../mcp/tool-handlers.js";
import type { SessionState } from "../store/app-store.js";
import type { ActivityLog } from "./activity-log.js";
import { startAssignedTicket } from "./board-tickets/start.js";
import type { BoardTicketStarter } from "./board-tickets/link.js";
import { cleanPromptArgument } from "./first-prompt.js";
import { resolveAllowedCwd } from "./paths.js";
import { recordPlanStepTitle } from "./plan.js";
import { OrchestratorRefusal } from "./refusal.js";
import { startedByOrchestrator } from "./started-sessions.js";
import { sanitizeTypedText, typeIntoSession } from "./type-text.js";

export { OrchestratorRefusal } from "./refusal.js";
export { _clearStartedByOrchestrator, wasStartedByOrchestrator } from "./started-sessions.js";

/** The tools this slice implements. */
export const ORCHESTRATOR_TOOLS_2A = [
  "list_sessions",
  "read_session",
  "start_session",
  "send_to_session",
  "stop_session",
  "notify_user",
] as const satisfies readonly FlaioMcpExtensionToolName[];

export type OrchestratorToolName = (typeof ORCHESTRATOR_TOOLS_2A)[number];

/** Sessions started by the orchestrator that may run at the same time. */
export const MAX_ORCHESTRATOR_SESSIONS = 4;
/** Longest first prompt of start_session: the contract's maximum (same cap as send_to_session). */
export const START_PROMPT_MAX = START_SESSION_PROMPT_MAX;
/** Longest line read_session returns. */
export const READ_LINE_MAX = 1000;
/** notify_user calls accepted per hour. */
export const NOTIFY_PER_HOUR = 20;

/** The part of an AgentSession the tools use. */
export interface SessionHandle {
  readonly id: string;
  readonly status: AgentStatus;
  readonly detailedStatus: DetailedStatus;
  getPlainText(maxLines?: number): string[];
  write(data: string): void;
  start(options?: { prompt?: string; model?: string }): Promise<void>;
}

/** The part of a driver the tools use. */
export interface DriverHandle {
  readonly name: string;
  checkInstalled(): Promise<boolean>;
}

export interface OrchestratorToolDeps {
  getConfig: () => OrchestratorConfig;
  /** Flaio session id of the pinned orchestrator session; null while it is not running. */
  getOrchestratorSessionId: () => string | null;
  listSessions: () => SessionState[];
  getSession: (sessionId: string) => SessionHandle | null;
  /** Create a session without starting it and without taking the user's focus. */
  createSession: (driverName: string, cwd: string) => SessionHandle | null;
  closeSession: (sessionId: string) => void;
  getDriver: (name: string) => DriverHandle | undefined;
  getTicketId: (sessionId: string) => string | undefined;
  /** epoch ms of the session's last output or status change, when tracked. */
  lastActivityAt: (sessionId: string) => number | null;
  /** Called before the orchestrator stops a session, so its exit is not reported back as an event. */
  expectExit: (sessionId: string) => void;
  notify: (notification: { message: string; urgency: "low" | "normal" | "high" }) => Promise<void>;
  log: ActivityLog;
  /** Tickets assigned from the board that wait for the orchestrator; null while the relay client is not there. */
  boardTickets?: () => BoardTicketStarter | null;
  /** Ids of sessions the orchestrator started (shared with wasStartedByOrchestrator). */
  started?: Set<string>;
  maxSessions?: number;
  now?: () => number;
  /** Delay before Enter in send_to_session (tests). */
  submitDelayMs?: number;
}

type Handlers = { [N in OrchestratorToolName]: ExtensionToolHandler<N> };

/**
 * Lines that mean the agent is showing an approval dialog. Status detection is
 * partly heuristic (a trust or approval dialog can look like "waiting for
 * input" to the terminal poller), so send_to_session also refuses when the
 * bottom of the screen shows the shape of such a dialog: a numbered or
 * selected Yes / No / Allow option, or a y/n question. Prose alone ("do you
 * want to proceed?") does not match, so an agent asking a question in its
 * reply can still be answered.
 */
const PERMISSION_PROMPT_PATTERNS: RegExp[] = [
  // "❯ 1. Yes", "  2. Yes, and don't ask again", "3. No, and tell Claude…", "● 1. Allow once"
  /^[\s│|]*[❯›>●○◉◯*-]?\s*\d+[.)]\s*(yes|no|allow|approve|deny|reject|proceed|trust|always|cancel)\b/i,
  // "❯ Yes, I trust this folder", "› Allow once"
  /^[\s│|]*[❯›●◉]\s*(yes|no|allow|approve|deny|reject|trust)\b/i,
  /\(y\/n\)|\[y\/n\]|\(yes\/no\)|\[yes\/no\]/i,
];

/** Non-blank rows at the bottom of the screen that are checked for an approval dialog. */
const PERMISSION_SCAN_LINES = 15;
/** Buffer rows read to find them (the buffer ends with the viewport's blank rows). */
const PERMISSION_SCAN_WINDOW = 200;

export function looksLikePermissionPrompt(lines: readonly string[]): boolean {
  const tail = lines.filter((l) => l.trim() !== "").slice(-PERMISSION_SCAN_LINES);
  return tail.some((line) => PERMISSION_PROMPT_PATTERNS.some((re) => re.test(line)));
}

function detailOf(d: DetailedStatus | undefined): string | null {
  return d && "detail" in d ? d.detail : null;
}

export function createOrchestratorTools(deps: OrchestratorToolDeps): Handlers {
  const now = deps.now ?? Date.now;
  const started = deps.started ?? startedByOrchestrator;
  const maxSessions = deps.maxSessions ?? MAX_ORCHESTRATOR_SESSIONS;
  const notifyTimes: number[] = [];

  /** Wrap a handler: check the caller, run it, and record the outcome either way. */
  function tool<N extends OrchestratorToolName>(
    name: N,
    run: (input: ToolInput<N>, ctx: ToolContext) => Promise<{ result: ToolResult<N>; detail?: string }>,
    /** What of the input is worth keeping in the log (default: all of it). */
    logInput: (input: ToolInput<N>) => unknown = (input) => input,
  ): ExtensionToolHandler<N> {
    return async (ctx, input) => {
      try {
        const own = deps.getOrchestratorSessionId();
        if (ctx.toolset !== "orchestrator" || !ctx.sessionId || !own || ctx.sessionId !== own) {
          throw new OrchestratorRefusal("only the running orchestrator session may use this tool");
        }
        const { result, detail } = await run(input, ctx);
        deps.log.record({ type: "tool", action: name, outcome: "ok", detail, input: logInput(input) });
        return result;
      } catch (err) {
        const refused = err instanceof OrchestratorRefusal;
        const message = err instanceof Error ? err.message : String(err);
        deps.log.record({
          type: "tool",
          action: name,
          outcome: refused ? "refused" : "error",
          detail: refused ? message.replace(/^Refused: /, "") : message,
          input: logInput(input),
        });
        throw err;
      }
    };
  }

  function requireSession(sessionId: string): { state: SessionState; handle: SessionHandle } {
    const state = deps.listSessions().find((s) => s.id === sessionId);
    const handle = deps.getSession(sessionId);
    if (!state || !handle) throw new OrchestratorRefusal(`there is no session ${sessionId}; call list_sessions for the current ids`);
    return { state, handle };
  }

  function isWaitingPermission(state: SessionState | undefined, handle: SessionHandle): boolean {
    return (
      state?.status === "waiting_permission" ||
      state?.detailedStatus?.state === "waiting_permission" ||
      handle.status === "waiting_permission" ||
      handle.detailedStatus.state === "waiting_permission"
    );
  }

  function runningStartedSessions(): number {
    let n = 0;
    for (const s of deps.listSessions()) {
      if (started.has(s.id) && s.status !== "exited") n += 1;
    }
    return n + (deps.boardTickets?.()?.startingCount() ?? 0);
  }

  function requireFreeSlot(): void {
    const running = runningStartedSessions();
    if (running < maxSessions) return;
    throw new OrchestratorRefusal(
      `${running} sessions you started are still running (limit ${maxSessions}); stop one or wait for one to finish`,
    );
  }

  return {
    list_sessions: tool("list_sessions", async () => {
      const own = deps.getOrchestratorSessionId();
      const sessions = deps.listSessions().map((s) => ({
        sessionId: s.id,
        driver: s.driverName,
        displayName: s.displayName,
        cwd: s.cwd,
        status: s.status,
        detailedStatus: detailOf(s.detailedStatus),
        currentTool: s.currentTool ?? null,
        model: s.modelId ?? s.modelDisplayName ?? null,
        costUsd: typeof s.totalCostUsd === "number" ? s.totalCostUsd : null,
        contextUsedPercent: typeof s.usedPercentage === "number" ? s.usedPercentage : null,
        linesAdded: Number.isInteger(s.totalLinesAdded) ? (s.totalLinesAdded as number) : null,
        linesRemoved: Number.isInteger(s.totalLinesRemoved) ? (s.totalLinesRemoved as number) : null,
        ticketId: deps.getTicketId(s.id) ?? null,
        lastActivityAt: deps.lastActivityAt(s.id) ?? now(),
        isOrchestrator: s.id === own,
      }));
      return { result: { sessions }, detail: `${sessions.length} session(s)` };
    }),

    read_session: tool("read_session", async (input) => {
      const { handle } = requireSession(input.sessionId);
      const all = handle.getPlainText();
      // The terminal buffer ends with the blank rows of the viewport.
      let end = all.length;
      while (end > 0 && (all[end - 1] ?? "").trim() === "") end -= 1;
      const start = Math.max(0, end - input.maxLines);
      const lines = all.slice(start, end).map((l) => (l.length > READ_LINE_MAX ? `${l.slice(0, READ_LINE_MAX)}…` : l));
      return {
        result: { sessionId: input.sessionId, lines, truncated: start > 0 },
        detail: `${input.sessionId} ${lines.length} line(s)`,
      };
    }),

    start_session: tool(
      "start_session",
      async (input) => {
        const config = deps.getConfig();
        if (!config.enabled) throw new OrchestratorRefusal("the orchestrator is disabled in the Flaio settings");
        if (input.ticketId !== undefined) {
          return startAssignedTicket(input.ticketId, input, { desk: deps.boardTickets?.() ?? null, requireFreeSlot });
        }
        if (input.mode !== undefined) throw new OrchestratorRefusal("mode is only for a ticket assigned from the board; give its ticketId");
        if (input.driver === undefined || input.cwd === undefined) {
          throw new OrchestratorRefusal("driver and cwd are required when no ticketId is given");
        }

        if (!isSafeAgentArg(input.driver)) throw new OrchestratorRefusal("invalid driver name");
        const driver = deps.getDriver(input.driver);
        if (!driver) throw new OrchestratorRefusal(`unknown driver "${input.driver}"`);
        if (input.model !== undefined && !isSafeAgentArg(input.model)) throw new OrchestratorRefusal("invalid model name");

        const prompt = input.prompt === undefined ? undefined : cleanPromptArgument(input.prompt);

        const cwd = resolveAllowedCwd(input.cwd, config.allowedDirs);
        if (!cwd.ok) throw new OrchestratorRefusal(cwd.reason);

        requireFreeSlot();
        if (!(await driver.checkInstalled())) {
          throw new OrchestratorRefusal(`the ${input.driver} CLI is not installed on this machine`);
        }

        const session = deps.createSession(driver.name, cwd.path);
        if (!session) throw new Error(`Could not create a ${input.driver} session`);
        started.add(session.id);
        recordPlanStepTitle(session.id, prompt);
        try {
          await session.start({ prompt, model: input.model });
        } catch (err) {
          started.delete(session.id);
          deps.expectExit(session.id);
          deps.closeSession(session.id);
          throw new Error(`The session failed to start: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
        }
        return { result: { sessionId: session.id }, detail: `${session.id} ${driver.name} in ${cwd.path}` };
      },
    ),

    send_to_session: tool("send_to_session", async (input) => {
      if (input.sessionId === deps.getOrchestratorSessionId()) {
        throw new OrchestratorRefusal("you cannot send input to your own session");
      }
      const { state, handle } = requireSession(input.sessionId);
      if (state.status === "exited" || handle.status === "exited") {
        throw new OrchestratorRefusal(`session ${input.sessionId} has exited`);
      }
      if (state.interactive === false) {
        throw new OrchestratorRefusal(`session ${input.sessionId} is a non-interactive run and takes no input`);
      }
      const permissionRefusal = () =>
        new OrchestratorRefusal(
          `session ${input.sessionId} is waiting for a permission decision; only the user may answer it (use notify_user if they should look)`,
        );
      if (isWaitingPermission(state, handle)) throw permissionRefusal();
      if (looksLikePermissionPrompt(handle.getPlainText(PERMISSION_SCAN_WINDOW))) {
        throw new OrchestratorRefusal(
          `session ${input.sessionId} seems to be showing an approval or trust dialog; only the user may answer it (use notify_user if they should look)`,
        );
      }
      if (!sanitizeTypedText(input.text)) throw new OrchestratorRefusal("the text is empty after removing control characters");

      const outcome = await typeIntoSession(handle, input.text, {
        submit: input.submit,
        delayMs: deps.submitDelayMs,
        // A permission prompt that appeared while typing must not get our Enter.
        maySubmit: () => {
          const current = deps.listSessions().find((s) => s.id === input.sessionId);
          return !!current && !isWaitingPermission(current, handle);
        },
      });
      if (outcome === "held") {
        throw new OrchestratorRefusal(
          `session ${input.sessionId} started waiting for a permission decision while the text was typed; Enter was not pressed`,
        );
      }
      return { result: { ok: true }, detail: `${input.sessionId} ${outcome}` };
    }),

    stop_session: tool("stop_session", async (input) => {
      if (input.sessionId === deps.getOrchestratorSessionId()) {
        throw new OrchestratorRefusal("you cannot stop the orchestrator session");
      }
      requireSession(input.sessionId);
      deps.expectExit(input.sessionId);
      deps.closeSession(input.sessionId);
      return { result: { ok: true }, detail: input.sessionId };
    }),

    notify_user: tool("notify_user", async (input) => {
      const message = sanitizeTypedText(input.message).trim();
      if (!message) throw new OrchestratorRefusal("the message is empty");
      const at = now();
      while (notifyTimes.length > 0 && at - (notifyTimes[0] ?? 0) >= 60 * 60 * 1000) notifyTimes.shift();
      if (notifyTimes.length >= NOTIFY_PER_HOUR) {
        throw new OrchestratorRefusal(`more than ${NOTIFY_PER_HOUR} notifications in the last hour; batch what you have to say`);
      }
      notifyTimes.push(at);
      await deps.notify({ message, urgency: input.urgency });
      return { result: { ok: true }, detail: `[${input.urgency}] ${message.replace(/\s+/g, " ").slice(0, 80)}` };
    }),
  };
}

/** Attach the handlers to the MCP tool registry. Returns a function that detaches them. */
export function registerOrchestratorTools(deps: OrchestratorToolDeps): () => void {
  const handlers = createOrchestratorTools(deps);
  const offs = [
    registerToolHandler("list_sessions", handlers.list_sessions),
    registerToolHandler("read_session", handlers.read_session),
    registerToolHandler("start_session", handlers.start_session),
    registerToolHandler("send_to_session", handlers.send_to_session),
    registerToolHandler("stop_session", handlers.stop_session),
    registerToolHandler("notify_user", handlers.notify_user),
  ];
  return () => {
    for (const off of offs) off();
  };
}
