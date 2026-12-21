---
"flaio-cli": patch
---

Ticket agents can now push their own ticket branch and open pull requests (`gh pr create`) without a prompt. Force pushes, pushes to main or master, remote branch deletes, merging a pull request, marking one ready and changing its base stay blocked. Flaio still pushes the branch when a phase completes.
