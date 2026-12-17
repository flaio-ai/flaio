---
"flaio-cli": patch
---

`flaio setup --global` now writes absolute, lasting paths for the background daemon, the user MCP server and the hooks, so the daemon starts under launchd and systemd for global npm installs (nvm, Homebrew, fnm, Volta and others). Setup checks that the daemon actually started and warns if it did not. Running setup through npx or from a temp folder now skips the service with instructions instead of writing a path that disappears. Also removes a Sentry warning printed on every command.
