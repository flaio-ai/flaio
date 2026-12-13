---
"flaio-cli": patch
---

Stay signed in across long runs. Flaio processes (the TUI, `flaio mcp`, one-off commands) now share sign-in tokens through the config file instead of each keeping its own copy, so one process refreshing no longer signs the others out. If a session does expire, `flaio login` in any terminal replaces it and a running Flaio reconnects by itself, without `flaio logout` or a restart.
