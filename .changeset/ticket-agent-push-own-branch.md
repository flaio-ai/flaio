---
"flaio-cli": patch
---

Ticket agents can now push their own ticket branch without a prompt. Opening a pull request still asks you, since the platform opens the ticket's own. Every ticket job, including those where Flaio does not push, now has these denied outright: force pushes, pushes to main or master, refspec pushes and remote branch deletes, `--all`, `--mirror` and `--prune` pushes, merging a pull request, marking one ready, changing its base, and `gh api`. Flaio still pushes the branch when a phase completes.
