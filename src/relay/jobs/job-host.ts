import type { AgentStatus, TicketSpawnConfig, TicketSpawnOptions } from "../../agents/drivers/base-driver.js";

/** The subset of AgentSession the runner uses (lets tests pass a fake). */
export interface JobAgentSession {
  readonly id: string;
  readonly status: AgentStatus;
  startTicket(options: Omit<TicketSpawnOptions, "cwd">, extraEnv?: Record<string, string>): Promise<TicketSpawnConfig>;
  write(data: string): void;
  onRawData(listener: (data: string) => void): () => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mirrors EventEmitter's signature
  on(event: string, listener: (...args: any[]) => void): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mirrors EventEmitter's signature
  removeListener(event: string, listener: (...args: any[]) => void): unknown;
}

export interface ResolvedWorktree {
  effectiveCwd: string;
  worktreePath: string | null;
  branchName: string | null;
}
