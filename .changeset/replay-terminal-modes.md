---
"flaio-cli": patch
---

Web viewers of a session now get an exact snapshot of the agent's terminal when they open it, instead of the last 100 KB of raw output. Full-screen agents keep their input bar and stay scrollable, and live output that arrives during the replay can no longer land in the middle of it. On a slow connection that had to drop live output, viewers get a fresh snapshot once the connection catches up instead of a garbled screen.
