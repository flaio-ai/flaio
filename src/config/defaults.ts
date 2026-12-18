export const DEFAULTS = {
  ui: {
    sidebarWidth: 24,
    narrowBreakpoint: 100,
    targetFps: 30,
  },
  agents: {
    statusCheckInterval: 1000,
    detectorInterval: 5000,
    ticketIdleTimeoutMs: 20 * 60 * 1000,
    /** Ticket jobs this runner advertises it can run at once (cli_runner_register). */
    maxConcurrentJobs: 2,
    /** Days after a ticket's last job before its clean worktree + tracker entry are removed (0 = never). */
    ticketRetentionDays: 14,
  },
  connectors: {
    slack: {
      pollInterval: 2000,
      timeout: 300000,
    },
  },
  orchestrator: {
    enabled: false,
    driver: "claude",
    allowedDirs: [] as readonly string[],
    wakeOn: [
      "session_waiting_input",
      "session_waiting_permission",
      "session_exited",
      "session_stuck",
      "phase_complete",
    ] as readonly string[],
    dailyWakeLimit: 50,
  },
  relay: {
    enabled: false,
    autoConnect: true,
    defaultShareMode: "read-write" as const,
    maxReplayBufferKB: 100,
    e2eEncryption: true,
    relayUrl: "wss://api.flaio.ai",
    authUrl: "https://flaio.ai/auth/cli",
    /** Send a content-free summary (cli_session_summary) when a session in an organisation's repository ends. */
    sendSessionSummaries: true,
    /** Teammates may answer this user's agents' questions with free text (not only the offered options). */
    allowTeammateTextAnswers: false,
    /** Teammates may watch this user's session terminals read-only. */
    shareTerminalWithTeam: true,
    machineName: "",
  },
} as const;
