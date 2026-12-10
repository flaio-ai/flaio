---
"flaio-cli": patch
---

Ticket jobs now get their work to the remote: after a successful `implement`, `review_fixes` or `ci_fix` phase the runner pushes the ticket branch to `origin` (never a force push) and reports the pushed commit as `gitContext.headSha` in `cli_phase_complete`. A push that cannot happen fails the job with the reason instead of reporting success, and uncommitted changes to tracked files fail the job rather than being left behind silently. Before a job starts in an existing ticket worktree the branch is fetched and fast-forwarded; a diverged branch fails the job without touching local commits. Ticket agents are told to commit and leave the push to Flaio, and they start with an allow-list (Flaio MCP tools, read and search tools, git read and commit commands) so routine steps no longer wait on permission prompts.
