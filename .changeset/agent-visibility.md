---
"flaio-cli": minor
---

The orchestrator and the sessions it starts are now easy to tell apart. In the TUI the orchestrator is marked `◎` in its row, tab and header, the sessions it started sit under it marked `↳`, job sessions are marked `»`, and the header of the active session says who started it. Sessions also report their role (orchestrator, worker, interactive), parent orchestrator, job, ticket, driver and runner when they register with the relay, so the web app can show the orchestrator with its sessions nested under it. Older relays ignore the new fields.
