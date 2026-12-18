import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { tightenPrivateDirSync } from "./private-dir.js";
import { DEFAULTS } from "./defaults.js";
import { normalizeUserIds } from "../connectors/sender-allowlist.js";
import { parseWorkspaceId } from "../contracts/workspace.js";

const SlackConfigSchema = z.object({
  enabled: z.boolean().default(false),
  botToken: z.string().optional(),
  appToken: z.string().optional(),
  channelId: z.string().optional(),
  pollInterval: z.number().default(DEFAULTS.connectors.slack.pollInterval),
  timeout: z.number().default(DEFAULTS.connectors.slack.timeout),
  /**
   * Slack member ids allowed to send prompts and answer permission requests.
   * Accepts an array or a comma separated string (as `flaio settings set`
   * writes it). Empty: every human reply is ignored (fail closed).
   */
  allowedUserIds: z.preprocess(
    (v) => (v === undefined ? undefined : normalizeUserIds(v)),
    z.array(z.string()).default(() => []),
  ),
});

const RelayConfigSchema = z.object({
  enabled: z.boolean().default(DEFAULTS.relay.enabled),
  authToken: z.string().optional(),
  refreshToken: z.string().optional(),
  autoConnect: z.boolean().default(DEFAULTS.relay.autoConnect),
  defaultShareMode: z
    .enum(["read-only", "read-write"])
    .default(DEFAULTS.relay.defaultShareMode),
  maxReplayBufferKB: z.number().default(DEFAULTS.relay.maxReplayBufferKB),
  e2eEncryption: z.boolean().default(DEFAULTS.relay.e2eEncryption),
  relayUrl: z.string().default(DEFAULTS.relay.relayUrl),
  authUrl: z.string().default(DEFAULTS.relay.authUrl),
  sendSessionSummaries: z.boolean().default(DEFAULTS.relay.sendSessionSummaries),
  allowTeammateTextAnswers: z.boolean().default(DEFAULTS.relay.allowTeammateTextAnswers),
  shareTerminalWithTeam: z.boolean().default(DEFAULTS.relay.shareTerminalWithTeam),
  machineName: z
    .preprocess((value) => (value == null ? value : String(value)), z.string())
    .catch(DEFAULTS.relay.machineName),
});

const WorktreeConfigSchema = z.object({
  planning: z.boolean().default(false),
  interactivePlanning: z.boolean().default(false),
  implementation: z.boolean().default(true),
});

const UiConfigSchema = z.object({
  sidebarWidth: z.number().default(DEFAULTS.ui.sidebarWidth),
  narrowBreakpoint: z.number().default(DEFAULTS.ui.narrowBreakpoint),
  targetFps: z.number().default(DEFAULTS.ui.targetFps),
  showCost: z.boolean().default(false),
});

const TelemetryConfigSchema = z.object({
  enabled: z.boolean().default(true),
  crashReports: z.boolean().default(true),
});

// z.object() strips unknown keys, so settings files that still carry the
// removed `connectors.discord` / `connectors.telegram` blocks keep loading;
// those keys are ignored and dropped the next time the config is saved.
const ConnectorsSchema = z.object({
  slack: SlackConfigSchema.default(() => SlackConfigSchema.parse({})),
});

const MemoryConfigSchema = z.object({
  /** Team memory: approved notes from the Flaio platform reach agents (MCP tools, system prompt). */
  enabled: z.boolean().default(true),
});

const ModelInfoSchema = z.object({ id: z.string(), displayName: z.string() });

const AgentsSchema = z.object({
  statusCheckInterval: z.number().default(DEFAULTS.agents.statusCheckInterval),
  detectorInterval: z.number().default(DEFAULTS.agents.detectorInterval),
  /** Per-driver model list override (driver name -> models). Drivers fall back to their built-in list. */
  models: z.record(z.string(), z.array(ModelInfoSchema)).default({}),
  /** Ticket jobs: how long an agent may sit idle (waiting for input) before the job is reported stuck. */
  ticketIdleTimeoutMs: z.number().default(DEFAULTS.agents.ticketIdleTimeoutMs),
  maxConcurrentJobs: z.number().int().min(1).default(DEFAULTS.agents.maxConcurrentJobs),
  ticketRetentionDays: z.number().min(0).default(DEFAULTS.agents.ticketRetentionDays),
});

/**
 * The orchestrator: one pinned supervisor agent session that can see and
 * control the user's other sessions (src/orchestrator). It spends the user's
 * tokens, so it is off unless enabled here.
 */
const OrchestratorConfigSchema = z.object({
  enabled: z.boolean().default(DEFAULTS.orchestrator.enabled),
  /** Agent CLI the orchestrator runs on. Must accept an MCP config on the command line. */
  driver: z.string().default(DEFAULTS.orchestrator.driver),
  model: z.string().optional(),
  /** Directories (and everything below them) in which the orchestrator may start sessions. Empty = none. */
  allowedDirs: z.array(z.string()).default(() => [...DEFAULTS.orchestrator.allowedDirs]),
  /**
   * Event kinds that wake the orchestrator (ORCHESTRATOR_EVENT_KINDS in
   * src/orchestrator/events.ts). Plain strings so a settings file naming a
   * kind this version does not know still loads; unknown kinds never match.
   */
  wakeOn: z.array(z.string()).default(() => [...DEFAULTS.orchestrator.wakeOn]),
  /** Most event batches delivered to the orchestrator per local day. 0 = never wake it. */
  dailyWakeLimit: z.number().int().min(0).default(DEFAULTS.orchestrator.dailyWakeLimit),
});

/**
 * The workspace this machine works in (`flaio workspace use`). Only an org
 * workspace is stored: no id means the personal workspace. `uid` is the
 * account that chose it, so signing in as someone else falls back to personal
 * instead of claiming the previous account's org. An id that is not a valid
 * org workspace id is dropped (personal), never an error.
 */
const WorkspaceConfigSchema = z
  .object({
    id: z.string().optional().catch(undefined),
    name: z.string().optional().catch(undefined),
    uid: z.string().optional().catch(undefined),
  })
  .transform((ws): { id?: string; name?: string; uid?: string } =>
    ws.id !== undefined && parseWorkspaceId(ws.id)?.kind === "org" && ws.uid
      ? { id: ws.id, name: ws.name, uid: ws.uid }
      : {},
  )
  .catch({});

const AppConfigSchema = z.object({
  ui: UiConfigSchema.default(() => UiConfigSchema.parse({})),
  connectors: ConnectorsSchema.default(() => ConnectorsSchema.parse({})),
  agents: AgentsSchema.default(() => AgentsSchema.parse({})),
  relay: RelayConfigSchema.default(() => RelayConfigSchema.parse({})),
  worktree: WorktreeConfigSchema.default(() => WorktreeConfigSchema.parse({})),
  telemetry: TelemetryConfigSchema.default(() => TelemetryConfigSchema.parse({})),
  memory: MemoryConfigSchema.default(() => MemoryConfigSchema.parse({})),
  orchestrator: OrchestratorConfigSchema.default(() => OrchestratorConfigSchema.parse({})),
  workspace: WorkspaceConfigSchema.default(() => WorkspaceConfigSchema.parse({})),
});

export type AppConfig = z.infer<typeof AppConfigSchema>;
export type SlackConfig = z.infer<typeof SlackConfigSchema>;
export type RelayConfig = z.infer<typeof RelayConfigSchema>;
export type WorktreeConfig = z.infer<typeof WorktreeConfigSchema>;
export type OrchestratorConfig = z.infer<typeof OrchestratorConfigSchema>;
export type WorkspaceConfig = z.infer<typeof WorkspaceConfigSchema>;

/** Parse a raw settings object (applies every default). Throws on an invalid one. */
export function parseConfig(raw: unknown): AppConfig {
  return AppConfigSchema.parse(raw);
}

const CONFIG_DIR = path.join(os.homedir(), ".config", "flaio");
const CONFIG_FILE = path.join(CONFIG_DIR, "settings.json");

// Legacy path for migration
const LEGACY_CONFIG_DIR = path.join(os.homedir(), ".config", "agent-manager");

export function loadConfig(): AppConfig {
  // Migrate legacy config dir if new one doesn't exist yet
  if (!fs.existsSync(CONFIG_DIR) && fs.existsSync(LEGACY_CONFIG_DIR)) {
    fs.cpSync(LEGACY_CONFIG_DIR, CONFIG_DIR, { recursive: true });
  }
  // Holds tokens: owner-only, also when an older release created it 0755.
  tightenPrivateDirSync(CONFIG_DIR);

  try {
    if (fs.existsSync(CONFIG_FILE)) {
      // Tighten permissions on existing config files (contains auth tokens)
      try { fs.chmodSync(CONFIG_FILE, 0o600); } catch { /* best effort */ }
      const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8"));
      return AppConfigSchema.parse(raw);
    }
  } catch {
    // Invalid config — use defaults
  }
  return AppConfigSchema.parse({});
}

/** The sign-in tokens as they are on disk right now. */
export interface StoredTokens {
  authToken?: string;
  refreshToken?: string;
}

/**
 * Read only the sign-in tokens from the config file.
 *
 * Several Flaio processes share this file (the TUI, `flaio mcp` children,
 * one-off commands), and refresh tokens are single-use: whichever process
 * refreshes last holds the only valid pair. The file is therefore the source
 * of truth for tokens, and a process's in-memory copy is only a cache.
 *
 * Returns null when the file is missing or unreadable (nothing to adopt).
 */
export function readStoredTokens(): StoredTokens | null {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8")) as {
      relay?: { authToken?: unknown; refreshToken?: unknown };
    };
    const relay = raw?.relay ?? {};
    return {
      authToken: typeof relay.authToken === "string" ? relay.authToken : undefined,
      refreshToken: typeof relay.refreshToken === "string" ? relay.refreshToken : undefined,
    };
  } catch {
    return null;
  }
}

export function saveConfig(config: AppConfig): void {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  tightenPrivateDirSync(CONFIG_DIR);
  // Write to a temp file and rename, so another process never reads a
  // half-written file (which would look like "no tokens" to it).
  const tmp = `${CONFIG_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(
    tmp,
    JSON.stringify(config, null, 2) + "\n",
    { encoding: "utf-8", mode: 0o600 },
  );
  fs.renameSync(tmp, CONFIG_FILE);
}

export function getConfigPath(): string {
  return CONFIG_FILE;
}

/** Flaio's config directory (~/.config/flaio). Other state files (e.g. tickets.json) live here. */
export function getConfigDir(): string {
  return CONFIG_DIR;
}
