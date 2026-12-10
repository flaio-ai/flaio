---
"flaio-cli": minor
---

Team memory: notes your team approved on the Flaio platform now reach your agents. Agents get two tools from the Flaio MCP server, `search_team_memory` (reads the notes delivered for the session's repository first, then asks the platform) and `propose_memory` (suggests a note; a teammate approves it on the platform before anyone else sees it). Ticket agents have both tools. Ordinary interactive Claude Code sessions get them too while the CLI is connected to the platform, and start with the notes already delivered for the same directory as clearly marked reference material in the system prompt, inside a size budget. Notes that arrive after a session has started are reached through `search_team_memory`; running sessions are never restarted. Flaio writes nothing into `CLAUDE.md`, `AGENTS.md`, `GEMINI.md` or `~/.claude` for this. Other drivers' own sessions are unchanged for now. Set `memory.enabled` to `false` in the settings file to switch team memory off.
