---
"flaio-cli": patch
---

Show the agent's cursor and make scrolling work for agents that run full screen.

- The terminal view now draws a block cursor where the agent's cursor is. Agents such as current Claude Code rely on the terminal's own cursor instead of painting one, and Flaio keeps that cursor hidden, so nothing showed where you were typing. The cursor is not drawn while the agent hides it, while you are scrolled back in history, or for exited and non-interactive sessions.
- Mouse wheel and keyboard scrolling work again for agents on the alternate screen (for example Claude Code with `"tui": "fullscreen"`). There is no scrollback to scroll there, so the wheel is now handed to the agent when it asked for mouse reports (or sent as arrow keys when it did not), and Ctrl+U/Ctrl+D, PageUp/PageDown and Shift+Up/Down are passed through to it. Agents on the normal screen keep scrolling Flaio's scrollback as before.
- Rows containing double-width (CJK) characters are no longer rendered with an extra space after each wide character.
- A cursor that an agent paints as an inverse-video space in the last column of a row is no longer trimmed away. Scrolling and streaming output also repaint about three times as often, so they look smoother.
