import { createStore } from "zustand/vanilla";
import { AgentSession } from "../agents/agent-session.js";
import { getDriver } from "../agents/agent-registry.js";
import { AgentDetector, type DetectedAgent } from "../agents/agent-detector.js";
import type { AgentStatus } from "../agents/drivers/base-driver.js";
import { isSameDetailedStatus, type DetailedStatus } from "../agents/sideband/status-resolver.js";
import type { SessionStarter } from "../contracts/supervisor.js";

export interface SessionState {
  /** Short local id (`session-N`), unique only inside this Flaio process. */
  id: string;
  /** Globally unique id of the session (AgentSession.reportId): the session id of its summary. */
  reportId?: string;
  driverName: string;
  displayName: string;
  cwd: string;
  status: AgentStatus;
  /** Whether this session is interactive (TUI) or non-interactive (print mode) */
  interactive?: boolean;
  /** The CLI command string that was used to spawn this session */
  command?: string;
  /** Rich status from sideband hooks */
  detailedStatus?: DetailedStatus;
  /** Current tool being used (from hook events) */
  currentTool?: string;
  /** Model ID e.g. "claude-opus-4-6" (from status line metadata) */
  modelId?: string;
  /** Model display name (from status line metadata) */
  modelDisplayName?: string;
  /** Cumulative cost in USD (from status line metadata) */
  totalCostUsd?: number;
  /** Context window usage percentage 0-100 (from status line metadata) */
  usedPercentage?: number;
  /** Lines added this session */
  totalLinesAdded?: number;
  /** Lines removed this session */
  totalLinesRemoved?: number;
  /** Process exit code (0 = clean, non-zero = error/crash) */
  exitCode?: number;
  /** Signal that killed the process, when it did not exit on its own */
  exitSignal?: number;
  /** What started the session (absent = the user) */
  startedBy?: SessionStarter;
  /** epoch ms the session was created */
  startedAt?: number;
  /** True for the pinned orchestrator session (src/orchestrator). */
  isOrchestrator?: boolean;
  /** Id of the orchestrator session that started this one (startedBy "orchestrator"). */
  parentSessionId?: string;
  /** Job this session runs (startedBy "job"). */
  jobId?: string;
  /** Ticket this session works on, when the starter knows it. */
  ticketId?: string;
}

/** Where a session came from; set after creation with setSessionMeta. */
export type SessionOrigin = Pick<SessionState, "parentSessionId" | "jobId" | "ticketId">;

export interface AppState {
  sessions: SessionState[];
  activeSessionId: string | null;
  sidebarVisible: boolean;
  detectedAgents: DetectedAgent[];

  // Actions
  createSession: (driverName: string, cwd: string, cols?: number, rows?: number, scrollback?: number, startedBy?: SessionStarter) => AgentSession | null;
  closeSession: (sessionId: string) => void;
  switchSession: (sessionId: string) => void;
  nextSession: () => void;
  prevSession: () => void;
  toggleSidebar: () => void;
  getActiveSession: () => AgentSession | null;
  updateSessionStatus: (sessionId: string, status: AgentStatus) => void;
  updateSessionDetailed: (sessionId: string, detailed: DetailedStatus, toolName?: string) => void;
  updateSessionMetadata: (sessionId: string, meta: { modelId?: string; modelDisplayName?: string; totalCostUsd?: number; usedPercentage?: number; totalLinesAdded?: number; totalLinesRemoved?: number }) => void;
  setSessionMeta: (sessionId: string, meta: { interactive?: boolean; command?: string } & SessionOrigin) => void;
  adoptAgent: (agent: DetectedAgent, cols?: number, rows?: number) => Promise<AgentSession | null>;
}

// Keep actual AgentSession instances separate from serializable store state
const sessionInstances: Map<string, AgentSession> = new Map();

// Permission-pending guard: while a session is in this set, the driver's
// "running" poll is suppressed so it can't overwrite "waiting_permission".
// Unlike a full lock, non-running transitions (waiting_input, exited) are
// allowed through and auto-clear the guard — this prevents stuck badges
// even if the connector's requestPermission() never settles.
const permissionPending = new Set<string>();

export function setPermissionPending(sessionId: string): void {
  permissionPending.add(sessionId);
}

export function clearPermissionPending(sessionId: string): void {
  permissionPending.delete(sessionId);
}

const agentDetector = new AgentDetector();

export const appStore = createStore<AppState>((set, get) => ({
  sessions: [],
  activeSessionId: null,
  sidebarVisible: true,
  detectedAgents: [],

  createSession: (driverName: string, cwd: string, cols?: number, rows?: number, scrollback?: number, startedBy: SessionStarter = "user"): AgentSession | null => {
    const driver = getDriver(driverName);
    if (!driver) return null;

    const session = new AgentSession(driver, { cwd, cols, rows, scrollback });
    sessionInstances.set(session.id, session);

    session.on("status", (status) => {
      get().updateSessionStatus(session.id, status);
    });

    session.on("detailed_status", (detailed: DetailedStatus, toolName?: string) => {
      get().updateSessionDetailed(session.id, detailed, toolName);
    });

    session.on("metadata", (metadata: { modelId?: string; modelDisplayName?: string; totalCostUsd?: number; totalLinesAdded?: number; totalLinesRemoved?: number; contextWindow?: { usedPercentage?: number } }) => {
      get().updateSessionMetadata(session.id, {
        modelId: metadata.modelId,
        modelDisplayName: metadata.modelDisplayName,
        totalCostUsd: metadata.totalCostUsd,
        usedPercentage: metadata.contextWindow?.usedPercentage,
        totalLinesAdded: metadata.totalLinesAdded,
        totalLinesRemoved: metadata.totalLinesRemoved,
      });
    });

    session.on("exit", (code?: number, signal?: number) => {
      // Store the exit code before closing
      set((prev) => ({
        sessions: prev.sessions.map((s) =>
          s.id === session.id ? { ...s, exitCode: code, exitSignal: signal || undefined } : s,
        ),
      }));
      get().closeSession(session.id);
    });

    const state: SessionState = {
      id: session.id,
      reportId: session.reportId,
      driverName: driver.name,
      displayName: driver.displayName,
      cwd,
      status: "idle",
      startedBy,
      startedAt: Date.now(),
    };

    const prevActiveId = get().activeSessionId;
    if (prevActiveId) {
      const prevInstance = sessionInstances.get(prevActiveId);
      prevInstance?.pauseScreenBuffer();
    }

    set((prev) => ({
      sessions: [...prev.sessions, state],
      activeSessionId: session.id,
    }));

    return session;
  },

  closeSession: (sessionId: string) => {
    const instance = sessionInstances.get(sessionId);
    if (instance) {
      try {
        instance.kill();
      } finally {
        sessionInstances.delete(sessionId);
      }
    }
    permissionPending.delete(sessionId);

    set((prev) => {
      const sessions = prev.sessions.filter((s) => s.id !== sessionId);
      let activeSessionId = prev.activeSessionId;
      if (activeSessionId === sessionId) {
        activeSessionId = sessions[0]?.id ?? null;
      }
      return { sessions, activeSessionId };
    });

    // Resume screen buffer for the new active session after closing
    const newActiveId = get().activeSessionId;
    if (newActiveId) {
      const newActiveInstance = sessionInstances.get(newActiveId);
      newActiveInstance?.resumeScreenBuffer();
    }
  },

  switchSession: (sessionId: string) => {
    const prevActiveId = get().activeSessionId;
    if (prevActiveId && prevActiveId !== sessionId) {
      const prevInstance = sessionInstances.get(prevActiveId);
      prevInstance?.pauseScreenBuffer();
    }
    const nextInstance = sessionInstances.get(sessionId);
    nextInstance?.resumeScreenBuffer();
    set({ activeSessionId: sessionId });
  },

  nextSession: () => {
    const { sessions, activeSessionId } = get();
    if (sessions.length === 0) return;
    const idx = sessions.findIndex((s) => s.id === activeSessionId);
    const next = (idx + 1) % sessions.length;
    const nextSession = sessions[next];
    if (nextSession) set({ activeSessionId: nextSession.id });
  },

  prevSession: () => {
    const { sessions, activeSessionId } = get();
    if (sessions.length === 0) return;
    const idx = sessions.findIndex((s) => s.id === activeSessionId);
    const prev = (idx - 1 + sessions.length) % sessions.length;
    const prevSession = sessions[prev];
    if (prevSession) set({ activeSessionId: prevSession.id });
  },

  toggleSidebar: () => {
    set((prev) => ({ sidebarVisible: !prev.sidebarVisible }));
  },

  getActiveSession: (): AgentSession | null => {
    const { activeSessionId } = get();
    if (!activeSessionId) return null;
    return sessionInstances.get(activeSessionId) ?? null;
  },

  setSessionMeta: (sessionId: string, meta: { interactive?: boolean; command?: string } & SessionOrigin) => {
    set((prev) => ({
      sessions: prev.sessions.map((s) =>
        s.id === sessionId ? { ...s, ...meta } : s,
      ),
    }));
  },

  updateSessionDetailed: (sessionId: string, detailed: DetailedStatus, toolName?: string) => {
    // When sideband reports a state other than waiting_permission,
    // clear the permission guard and also sync the status field.
    // This is necessary because the connector-store sets status directly
    // in the store without updating AgentSession._status, so the
    // change-detection in setStatus() may have suppressed the event.
    const guardCleared = detailed.state !== "waiting_permission" && permissionPending.has(sessionId);
    if (guardCleared) {
      permissionPending.delete(sessionId);
    }
    const current = get().sessions.find((s) => s.id === sessionId);
    // Skip no-op updates (unless we need to sync status after clearing guard)
    const statusNeedsSync = guardCleared && current?.status !== detailed.state;
    if (!statusNeedsSync && isSameDetailedStatus(current?.detailedStatus, detailed) && current?.currentTool === toolName) return;
    set((prev) => ({
      sessions: prev.sessions.map((s) =>
        s.id === sessionId
          ? { ...s, detailedStatus: detailed, currentTool: toolName, ...(statusNeedsSync ? { status: detailed.state as AgentStatus } : {}) }
          : s,
      ),
    }));
  },

  updateSessionMetadata: (sessionId: string, meta: { modelId?: string; modelDisplayName?: string; totalCostUsd?: number; usedPercentage?: number; totalLinesAdded?: number; totalLinesRemoved?: number }) => {
    set((prev) => ({
      sessions: prev.sessions.map((s) =>
        s.id === sessionId ? { ...s, ...meta } : s,
      ),
    }));
  },

  updateSessionStatus: (sessionId: string, status: AgentStatus) => {
    if (permissionPending.has(sessionId)) {
      // During a pending permission, suppress the driver's "running" poll
      // so it can't overwrite the "waiting_permission" badge.
      // Other transitions (waiting_input, exited) mean the agent moved on
      // — auto-clear the guard and let the update through.
      if (status === "running") return;
      permissionPending.delete(sessionId);
    }
    // Skip no-op updates to avoid unnecessary state churn + subscriber callbacks
    const current = get().sessions.find((s) => s.id === sessionId);
    if (current?.status === status) return;
    set((prev) => ({
      sessions: prev.sessions.map((s) =>
        s.id === sessionId ? { ...s, status } : s,
      ),
    }));
  },

  adoptAgent: async (agent: DetectedAgent, cols?: number, rows?: number): Promise<AgentSession | null> => {
    const driver = getDriver(agent.driverName);
    if (!driver) return null;

    const cwd = agent.cwd ?? process.cwd();

    // Kill the external process and stop reporting it
    try {
      process.kill(agent.pid, "SIGTERM");
    } catch {
      // Process may have already exited
    }
    agentDetector.ignorePid(agent.pid);

    // Wait for the external process to fully exit before resuming
    const isAlive = (pid: number): boolean => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    };
    const deadline = Date.now() + 15000;
    while (isAlive(agent.pid) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 300));
    }
    // Extra grace period for session locks / file flush
    await new Promise((r) => setTimeout(r, 1000));

    const session = new AgentSession(driver, { cwd, cols, rows });
    sessionInstances.set(session.id, session);

    session.on("status", (status) => {
      get().updateSessionStatus(session.id, status);
    });

    session.on("detailed_status", (detailed: DetailedStatus, toolName?: string) => {
      get().updateSessionDetailed(session.id, detailed, toolName);
    });

    session.on("metadata", (metadata: { modelId?: string; modelDisplayName?: string; totalCostUsd?: number; totalLinesAdded?: number; totalLinesRemoved?: number; contextWindow?: { usedPercentage?: number } }) => {
      get().updateSessionMetadata(session.id, {
        modelId: metadata.modelId,
        modelDisplayName: metadata.modelDisplayName,
        totalCostUsd: metadata.totalCostUsd,
        usedPercentage: metadata.contextWindow?.usedPercentage,
        totalLinesAdded: metadata.totalLinesAdded,
        totalLinesRemoved: metadata.totalLinesRemoved,
      });
    });

    // Auto-close adopted sessions after a brief delay so user can see final output
    session.on("exit", (code?: number, signal?: number) => {
      set((prev) => ({
        sessions: prev.sessions.map((s) =>
          s.id === session.id ? { ...s, exitCode: code, exitSignal: signal || undefined } : s,
        ),
      }));
      get().updateSessionStatus(session.id, "exited");
      setTimeout(() => {
        get().closeSession(session.id);
      }, 3000);
    });

    const state: SessionState = {
      id: session.id,
      reportId: session.reportId,
      driverName: driver.name,
      displayName: driver.displayName,
      cwd,
      status: "starting",
      startedBy: "user",
      startedAt: Date.now(),
    };

    const prevActiveId = get().activeSessionId;
    if (prevActiveId) {
      const prevInstance = sessionInstances.get(prevActiveId);
      prevInstance?.pauseScreenBuffer();
    }

    set((prev) => ({
      sessions: [...prev.sessions, state],
      activeSessionId: session.id,
    }));

    await session.continueSession();
    return session;
  },
}));

export function getSessionInstance(sessionId: string): AgentSession | null {
  return sessionInstances.get(sessionId) ?? null;
}

agentDetector.on("change", (agents: DetectedAgent[]) => {
  // Filter out agents spawned by us
  const ownPids = new Set<number>();
  for (const instance of sessionInstances.values()) {
    const pid = instance.pid;
    if (pid) ownPids.add(pid);
  }
  const external = agents.filter((a) => !ownPids.has(a.pid));
  appStore.setState({ detectedAgents: external });
});

export function startAgentDetector(): void {
  agentDetector.start(5000);
}

export function stopAgentDetector(): void {
  agentDetector.stop();
}
