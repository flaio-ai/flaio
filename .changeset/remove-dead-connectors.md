---
"flaio-cli": patch
---

Remove the non-functional Discord and Telegram connector settings. Neither connector was ever wired up, so enabling them did nothing; the settings fields, config schema entries and status-bar icons are gone, and Slack is the only connector. Existing settings files that still contain `connectors.discord` or `connectors.telegram` keep loading — those keys are ignored. Also fix `flaio tickets update --agent` help to list all registered agent drivers.
