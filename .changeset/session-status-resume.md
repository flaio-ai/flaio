---
"flaio-cli": patch
---

A Claude Code session no longer shows as exited after `/resume` (or `/clear`) inside it: its status keeps following the resumed conversation. Session statuses also update faster: a change of detail (thinking, tool use, writing) reaches the sidebar and the web at once, and a turn that ends without a hook is noticed sooner.
