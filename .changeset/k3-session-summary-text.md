---
"flaio-cli": minor
---

Automatic session summaries: when your organisation turns session summaries on, a finished session (at least five minutes, or one with a commit, and not handed off) asks its own agent for a five-line summary from its local transcript, with a timeout and a git-facts fallback, and sends it with the session summary. Flaio stores it as a team note. The transcript never leaves your machine.
