---
"flaio-cli": minor
---

Slack connector: only allowlisted Slack users can drive a session. New setting `connectors.slack.allowedUserIds` (Settings, "Slack: Allowed User IDs"). Replies from anyone else in the channel, including `allow`/`deny`, no longer approve tool permissions or reach the agent as prompts; they get one private notice with their member ID, rate-limited. Bot messages stay ignored. With no IDs configured the connector fails closed: it ignores every reply and posts a setup hint when it connects. Existing Slack setups must add their member ID to keep replying from Slack.
