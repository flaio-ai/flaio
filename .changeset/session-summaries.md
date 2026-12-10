---
"flaio-cli": patch
---

Send a session summary to the Flaio platform when an agent session ends, so a team dashboard can show what agents delivered. The summary has identifiers and numbers only (driver, model, repository, the last segment of the working directory, start and end time, cost and line counts when the agent reports them, ticket, exit code, outcome, and what started the session): no prompt, no file names, no terminal content. It is sent only while the relay is connected and only for sessions whose repository the platform detected as belonging to an organisation. Set `relay.sendSessionSummaries` to `false` in the settings file to switch it off.
