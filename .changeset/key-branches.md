---
"flaio-cli": minor
---

Ticket branches are named by the ticket's key and title (`PAY-12-fix-login`) when the relay sends a key, and reported to the relay as soon as the worktree exists, so pull requests link back to their ticket. Tickets that already have a branch keep it, and a branch you made yourself is never taken over. On another machine or in a fresh clone, a ticket continues on its branch when the relay reports the last commit Flaio pushed there, the branch still contains it and it is not merged yet, so an open pull request gets the new commits; otherwise it continues the pushed commits on `ticket/<id>`. A ticket whose worktree is created while `origin` cannot be reached also uses `ticket/<id>`. `flaio tickets create` and `create_ticket` return the ticket's key, and repeat a request once with the same `Idempotency-Key` when no answer or a server error comes back.
