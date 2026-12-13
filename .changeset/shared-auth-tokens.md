---
"flaio-cli": patch
---

Stay signed in across long runs, sleep and outages.

- Flaio processes (the TUI, `flaio mcp`, one-off commands) share sign-in tokens through the config file, so one process refreshing no longer signs the others out.
- When the laptop wakes up, Flaio reconnects and renews its sign-in straight away instead of waiting for timeouts.
- The hourly token refresh happens in the background and no longer drops the remote connection.
- If a session really has expired, the status bar says so and Ctrl+L signs in again from inside Flaio; `flaio login` in any terminal works too. Either way the running sessions stay open. A notice also goes to your connected chat.
- `flaio logout` now ends the session on the server as well.
