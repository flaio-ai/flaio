---
"flaio-cli": minor
---

Team notes in agent prompts are layered (repository, product, team, organisation) with their kind, and private team notes are marked and never reused for another session. Agents are asked to add notes (live at once unless the organisation requires approval; propose_memory takes a kind and a visibility and says whether the note is live or pending) and to cite the notes that changed what they did. Each session header shows "Context: N loaded · M used", and Alt+K lists the notes. In Claude Code sessions Flaio did not start (`flaio setup --global`), search_team_memory, propose_memory and cite_team_memory now work through the flaio daemon.
