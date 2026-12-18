---
"flaio-cli": patch
---

Cmd+Backspace deletes the line in the agent's prompt in Warp too. Warp sends it to full-screen apps as a plain Backspace, so Flaio now turns on the kitty keyboard protocol in terminals that support it, and converts the keys back to the plain bytes the agents expect (Cmd+Backspace becomes Ctrl+U).
