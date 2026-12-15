---
"flaio-cli": minor
---

Workspaces: `flaio workspace list` shows Personal and the organizations you belong to (from the relay's new `GET /api/workspaces`), `flaio workspace use <id|name|personal>` stores the choice in `settings.json` (`workspace`), and `flaio workspace current` prints it. Ambiguous names and workspaces you do not belong to are rejected. The runner sends the chosen organization as an optional `workspaceId` on `cli_runner_register`; no value means personal, and older relays ignore it. `flaio status` and the TUI status bar show the current workspace.
