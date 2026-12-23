/** A call the orchestrator is not allowed to make. The message is what the agent sees. */
export class OrchestratorRefusal extends Error {
  constructor(message: string) {
    super(`Refused: ${message}`);
    this.name = "OrchestratorRefusal";
  }
}
