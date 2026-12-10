---
"flaio-cli": patch
---

Fixes where the new features meet. Session summaries now carry a unique id per session, so the summaries of one Flaio run no longer overwrite those of an earlier run on the platform. A ticket session that Flaio closes after its phase completed is reported as completed, a session whose task was handed to another agent as handed off, and sessions still open when you quit Flaio get their summary too. Agents are only offered Flaio tools that can work where they run: the team memory tools are no longer offered by the headless runner or a `flaio mcp` started by hand, where they failed, nor while `memory.enabled` is off. Ticket agents can call `search_team_memory` without a permission prompt; `propose_memory` still asks.
