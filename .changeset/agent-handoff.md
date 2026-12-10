---
"flaio-cli": minor
---

Hand a session's task to another agent. Alt+H opens "Hand off to…" for the active session: pick an installed agent, a model, and whether the current session stops. Flaio asks the current agent for a handoff note (summary, done, remaining, files, decisions, open questions), or assembles one from the terminal, git and the ticket workspace when the agent is busy or does not answer, and starts the new agent in the same directory with that note as its brief. The orchestrator can do the same through the `handoff_session` tool.
