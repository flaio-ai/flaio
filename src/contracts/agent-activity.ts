export type AgentActivityState = "idle" | "working" | "blocked" | "done" | "failed";

export type AgentIo = "read" | "write";

export interface AgentToolCall {
  toolUseId: string | null;
  tool: string;
  subject: string | null;
  io: AgentIo | null;
  startedAt: number;
  endedAt: number | null;
  failed: boolean;
}

export interface AgentActivity {
  id: string;
  parentSessionId: string;
  type: string | null;
  state: AgentActivityState;
  calls: number;
  errors: number;
  lastTool: string | null;
  lastSubject: string | null;
  lastIo: AgentIo | null;
  startedAt: number;
  endedAt: number | null;
  lastEventAt: number;
  pulseUntil: number | null;
  recentCalls: readonly AgentToolCall[];
}

export type SessionAgentActivity = Readonly<Record<string, AgentActivity>>;
