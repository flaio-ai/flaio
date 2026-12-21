---
"flaio": patch
---

Fix web sessions of full-screen agents that stopped scrolling after enough output: the relay replay now restores the agent's terminal modes (alternate screen, mouse reporting, cursor keys, bracketed paste) before the buffered output.
