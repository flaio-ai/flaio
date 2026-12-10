---
"flaio-cli": minor
---

Add the orchestrator (off by default): a pinned supervisor agent session that can see and control your other sessions. When `orchestrator.enabled` is true, Flaio starts one "Orchestrator" session on your own agent CLI with tools to list, read, start, message and stop sessions and to notify you. It is woken with one batched prompt when a session starts waiting, exits or stalls, or a ticket phase completes, up to `orchestrator.dailyWakeLimit` times a day. It can start sessions only inside `orchestrator.allowedDirs`, never answers another session's permission prompt, and every action is logged to `~/.config/flaio/orchestrator/activity.jsonl`. Standing instructions go in `~/.config/flaio/orchestrator.md`.

The sidebar now shows an overview row per session (agent, folder, status, current activity), pins the orchestrator first, and has an orchestrator activity feed (Alt+L).
