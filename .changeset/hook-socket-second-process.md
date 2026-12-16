---
"flaio-cli": patch
---

A second Flaio process on the same machine no longer takes over the first one's hook socket. It uses its own socket next to it, and on exit it removes only the socket it created. Before this, starting a second `flaio` cut the first one's agents off from Flaio's MCP tools ("Invalid or expired Flaio MCP session token") and from hook events.
