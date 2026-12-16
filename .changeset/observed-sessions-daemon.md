---
"flaio-cli": minor
---

See and answer Claude Code sessions Flaio did not start. `flaio setup --global` installs one Flaio hook per Claude Code event in your user settings (with a timestamped backup; old code-relay and duplicate Flaio hooks, and the old global `npx tsx` hooks, are replaced), registers the user-scope `flaio` MCP server and starts `flaio daemon` as a launchd / systemd user service. The daemon reports those sessions to Flaio as "observed": status, model, cost, a read-only conversation view, and what they need from you. Permission prompts and AskUserQuestion can be answered from the web, and a reply to a question at the end of a turn wakes the idle session. `flaio setup --uninstall` removes it all again and leaves your own hooks alone.

Fixes: hook timeouts were written in milliseconds (Claude Code reads seconds, so 310000 meant about 86 hours); they are now 600 and 10 and old values are repaired. A `claude` started by hand inside a Flaio tab no longer writes its events into that tab's status. Installing the per-app hooks into empty Claude settings no longer crashes.
