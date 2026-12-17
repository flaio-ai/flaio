// ---------------------------------------------------------------------------
// Team memory for ordinary interactive sessions (not only ticket jobs).
//
// When a plain session starts (AgentSession.start), this adds, depending on
// what the driver can take for its own sessions:
//   - the Flaio MCP server with the `session` toolset (search_team_memory,
//     propose_memory), when the relay is connected: drivers with
//     ticketCapabilities.mcpConfig that also honour an MCP config in
//     buildSpawnArgs (sessionSpawnCapabilities.mcpConfig);
//   - the active entries as appended system prompt, layered narrowest
//     first, each one delimited as reference material and inside a size
//     budget: drivers with
//     appendSystemPrompt in both capability sets.
// A driver that supports neither gets nothing, and the reason is recorded
// (getMemoryDelivery, debug log).
//
// Nothing is ever written into CLAUDE.md, AGENTS.md, GEMINI.md, ~/.claude or
// any other file of the user or the repository: the MCP config and settings
// live in a private temp dir that is deleted when the session ends, and the
// notes travel as a command line argument.
//
// Entries at spawn time: the relay only detects a session's repository after
// the session is registered, so a session never has its own entries yet. The
// prompt uses the last set delivered to an earlier session in the same working
// directory (TeamMemoryStore.getForCwd). The first session in a directory, and
// every entry approved later, is covered by the tools: the prompt tells the
// agent that search_team_memory exists. Running sessions are never restarted
// and nothing is typed into them.
//
// The same gap exists for org/team system instructions (relay_repo_detected,
// setSessionOrgSettings): they are still only merged into legacy relay_start_*
// jobs. This module does not change that; instructions are settings, not
// reference material, and are outside team memory.
// ---------------------------------------------------------------------------

import type { SessionSpawnExtender, SessionSpawnExtras } from "../agents/agent-session.js";
import { FLAIO_MCP_SERVER_NAME } from "../contracts/mcp-tools.js";
import { makeDebugLog } from "../connectors/debug.js";
import { disposeMcpSpawnConfig, getSessionMcpSpawnConfig, type McpSpawnConfig } from "../mcp/spawn-config.js";
import { buildMemoryPrompt } from "./memory-prompt.js";
import type { TeamMemoryStore } from "./memory-store.js";
import type { ContextTrackerStore } from "./context-tracker.js";

const debugLog = makeDebugLog("memory");

/**
 * Search only reads approved notes and a citation only records which notes
 * the session acted on (ids it already has, one capped sentence), so the
 * agent may call them without a permission prompt. propose_memory sends
 * agent-written text that other agents will read and keeps the agent's
 * normal permission flow.
 */
export const MEMORY_AUTO_ALLOWED_TOOLS = [
  `mcp__${FLAIO_MCP_SERVER_NAME}__search_team_memory`,
  `mcp__${FLAIO_MCP_SERVER_NAME}__cite_team_memory`,
];

export type MemorySkipReason =
  /** config memory.enabled is false */
  | "memory_disabled"
  /** print-mode run: not an interactive session */
  | "print_mode"
  /** the driver takes neither an MCP config nor a system prompt for its own sessions */
  | "driver_unsupported";

/** What a session got at spawn. */
export interface MemoryDelivery {
  sessionId: string;
  driver: string;
  /** The session has the Flaio MCP server with the `session` toolset. */
  mcp: boolean;
  /** Why it has no MCP server, when it has none. */
  mcpSkipped?: "driver_unsupported" | "relay_disconnected" | "config_failed";
  /** Entries written into the appended system prompt. */
  promptEntries: number;
  /** Entries left out of the prompt by the size budget. */
  promptOmitted: number;
  /** Why it has no system prompt text, when it has none. */
  promptSkipped?: "driver_unsupported" | "nothing_to_say";
  /** Set when the session got nothing at all. */
  skipped?: MemorySkipReason;
}

export interface MemorySpawnDeps {
  store: TeamMemoryStore;
  isEnabled: () => boolean;
  isRelayConnected: () => boolean;
  getSpawnConfig?: typeof getSessionMcpSpawnConfig;
  disposeSpawnConfig?: (cfg: McpSpawnConfig) => void;
  /** Notes written into the prompt count as loaded for the session (TUI context indicator). */
  tracker?: ContextTrackerStore;
}

const deliveries = new Map<string, MemoryDelivery>();

/** What team memory a session was started with; undefined for sessions this module never saw. */
export function getMemoryDelivery(sessionId: string): MemoryDelivery | undefined {
  return deliveries.get(sessionId);
}

export function forgetMemoryDelivery(sessionId: string): void {
  deliveries.delete(sessionId);
}

function record(delivery: MemoryDelivery): void {
  deliveries.set(delivery.sessionId, delivery);
  if (delivery.skipped) {
    debugLog(`session ${delivery.sessionId} (${delivery.driver}): no team memory at spawn (${delivery.skipped})`);
  } else {
    debugLog(
      `session ${delivery.sessionId} (${delivery.driver}): mcp=${delivery.mcp}${delivery.mcpSkipped ? ` (${delivery.mcpSkipped})` : ""}` +
        ` prompt entries=${delivery.promptEntries}${delivery.promptSkipped ? ` (${delivery.promptSkipped})` : ""}`,
    );
  }
}

/** Build the extender for AgentSession.start (setSessionSpawnExtender). */
export function createMemorySpawnExtender(deps: MemorySpawnDeps): SessionSpawnExtender {
  const getSpawnConfig = deps.getSpawnConfig ?? getSessionMcpSpawnConfig;
  const disposeSpawnConfig = deps.disposeSpawnConfig ?? disposeMcpSpawnConfig;

  return ({ id, cwd, driver, mode }): SessionSpawnExtras | null => {
    const nothing = (skipped: MemorySkipReason): null => {
      record({ sessionId: id, driver: driver.name, mcp: false, promptEntries: 0, promptOmitted: 0, skipped });
      return null;
    };
    if (!deps.isEnabled()) return nothing("memory_disabled");
    if (mode === "print") return nothing("print_mode");

    const canMcp = driver.ticketCapabilities.mcpConfig && driver.sessionSpawnCapabilities.mcpConfig;
    const canPrompt = driver.ticketCapabilities.appendSystemPrompt && driver.sessionSpawnCapabilities.appendSystemPrompt;
    if (!canMcp && !canPrompt) return nothing("driver_unsupported");

    const delivery: MemoryDelivery = { sessionId: id, driver: driver.name, mcp: false, promptEntries: 0, promptOmitted: 0 };
    const extras: SessionSpawnExtras = {};

    if (!canMcp) {
      delivery.mcpSkipped = "driver_unsupported";
    } else if (!deps.isRelayConnected()) {
      delivery.mcpSkipped = "relay_disconnected";
    } else {
      try {
        const cfg = getSpawnConfig(id, "session", { cwd, permissions: { allow: [...MEMORY_AUTO_ALLOWED_TOOLS], deny: [] } });
        extras.mcpConfigPath = cfg.mcpConfigPath;
        extras.settingsPath = cfg.settingsPath;
        extras.dispose = () => disposeSpawnConfig(cfg);
        delivery.mcp = true;
      } catch (err) {
        delivery.mcpSkipped = "config_failed";
        debugLog(`session ${id}: Flaio MCP config failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (!canPrompt) {
      delivery.promptSkipped = "driver_unsupported";
    } else {
      const remembered = deps.store.getForCwd(cwd);
      const prompt = buildMemoryPrompt(remembered?.entries ?? [], {
        repoFullName: remembered?.repoFullName ?? null,
        toolsAvailable: delivery.mcp,
        relayPrompt: remembered?.prompt ?? null,
      });
      if (prompt) {
        extras.appendSystemPrompt = prompt.text;
        delivery.promptEntries = prompt.included;
        delivery.promptOmitted = prompt.omitted;
        const included = new Set(prompt.includedIds);
        const entries = (remembered?.entries ?? []).filter((e) => included.has(e.id));
        if (entries.length > 0) deps.tracker?.getState().addLoaded(id, entries);
      } else {
        delivery.promptSkipped = "nothing_to_say";
      }
    }

    record(delivery);
    if (delivery.mcp || extras.appendSystemPrompt) deps.tracker?.getState().touch(id);
    return extras.mcpConfigPath || extras.appendSystemPrompt ? extras : null;
  };
}
