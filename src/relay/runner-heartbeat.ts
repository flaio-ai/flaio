import type { BoardTicketDesk } from "../orchestrator/board-tickets/desk.js";
import { isOrchestratorRunning, watchOrchestratorRunning } from "../orchestrator/board-tickets/running.js";
import type { CliRunnerHeartbeatMsg } from "./relay-protocol.js";

export interface RunnerHeartbeatOptions {
  runnerId: string;
  intervalMs: number;
  desk: Pick<BoardTicketDesk, "activeJobCount" | "activeJobIds">;
  /** False once the connection the runner registered on is gone: the heartbeat then ends itself. */
  isConnected(): boolean;
  send(msg: CliRunnerHeartbeatMsg): void;
}

/** cli_runner_heartbeat at every interval, and at once when the orchestrator starts or stops running. Returns the stop function. */
export function startRunnerHeartbeat({ runnerId, intervalMs, desk, isConnected, send }: RunnerHeartbeatOptions): () => void {
  const beat = (): void => {
    if (!isConnected()) return stop();
    send({
      type: "cli_runner_heartbeat",
      runnerId,
      activeJobs: desk.activeJobCount(),
      activeJobIds: desk.activeJobIds(),
      orchestratorRunning: isOrchestratorRunning(),
    });
  };
  const timer = setInterval(beat, intervalMs);
  timer.unref?.();
  const unwatch = watchOrchestratorRunning(beat);
  const stop = (): void => {
    clearInterval(timer);
    unwatch();
  };
  return stop;
}
