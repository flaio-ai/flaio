---
"flaio-cli": minor
---

Team memory usage tracking: a new `cite_team_memory` MCP tool lets agents say which team notes changed what they did (pre-allowed, like search). Notes returned by `search_team_memory` (local or relay answers) and citations are reported to the platform in batches (`cli_memory_usage`), so each session shows the notes it used. The team memory prompt asks agents to cite notes they acted on.
