# flaio

## 1.3.1

### Patch Changes

- c2e308f: Show the agent's cursor and make scrolling work for agents that run full screen.

  - The terminal view now draws a block cursor where the agent's cursor is. Agents such as current Claude Code rely on the terminal's own cursor instead of painting one, and Flaio keeps that cursor hidden, so nothing showed where you were typing. The cursor is not drawn while the agent hides it, while you are scrolled back in history, or for exited and non-interactive sessions.
  - Mouse wheel and keyboard scrolling work again for agents on the alternate screen (for example Claude Code with `"tui": "fullscreen"`). There is no scrollback to scroll there, so the wheel is now handed to the agent when it asked for mouse reports (or sent as arrow keys when it did not), and Ctrl+U/Ctrl+D, PageUp/PageDown and Shift+Up/Down are passed through to it. Agents on the normal screen keep scrolling Flaio's scrollback as before.
  - Rows containing double-width (CJK) characters are no longer rendered with an extra space after each wide character.
  - A cursor that an agent paints as an inverse-video space in the last column of a row is no longer trimmed away. Scrolling and streaming output also repaint about three times as often, so they look smoother.

## 1.3.0

### Minor Changes

- d7b7ade: Upgrade to Ink 8, Sentry 11, posthog-node 6, commander 15 and the Slack SDKs' latest majors. Node.js 22.22 or newer is now required. Sentry's data collection is pinned to what version 10 sent by default, and `ws` is now a declared dependency.

### Patch Changes

- 35d9465: Fix memory leaks that crashed the CLI after 1-2 hours. React was running its development build, which records a performance entry for every render that Node never frees; the CLI now always loads React's production build, whatever NODE_ENV is set to, without changing the environment agents inherit. The terminal view also no longer feeds Ink's unbounded text-measurement cache, and updates rows in place instead of remounting them. Dependencies are updated within their current major versions.

## 1.2.0

### Minor Changes

- Add Codex CLI support: spawn, resume and continue Codex sessions, detect and adopt standalone `codex` processes, and install/update it from Settings > Agents.
- Run agent jobs from the Flaio web app: ticket jobs through the job runner, and pull request review and fix jobs (`submit_review` MCP tool, PR checkouts in isolated worktrees, guarded fix commits). Adds a headless `flaio runner` command and an OpenCode driver for cloud runners.

## 1.1.3-beta.0

### Patch Changes

- Fix CLI crash after ~20h: memory leak fixes, OOM crash recovery with heartbeat monitoring, and sustained heap growth detection. Update all dependencies to latest versions (xterm 6, commander 14, zod 4, vitest 4, typescript 5.9).

## 1.1.2

### Patch Changes

- Fix worktree race conditions, crash resilience, and memory issues

## 1.1.1

### Patch Changes

- Fix token refresh: add proactive refresh before expiry and fix reconnect race condition

## 1.1.0

### Minor Changes

- fc16aee: Migrate CLI token refresh from Firebase Auth to custom endpoint with rotating refresh tokens

## 1.1.0-beta.0

### Minor Changes

- Migrate CLI token refresh from Firebase Auth to custom endpoint with rotating refresh tokens

## 1.0.15

### Patch Changes

- Reduce memory pressure and fix resource leaks across CLI

## 1.0.14

### Patch Changes

- Fix memory leaks and performance bottlenecks in CLI

## 1.0.13

### Patch Changes

- Expand CLI analytics with Sentry tracing, profiling, and PostHog instrumentation

## 1.0.12

### Patch Changes

- Fix Slack duplicate/ghost messages, performance bottlenecks, and UX improvements

## 1.0.11

### Patch Changes

- Patch version bump

## 1.0.10

### Patch Changes

- 8e62eab: Reduce memory usage: skip no-op Zustand state updates, cap planning session buffers at 2MB, release ScreenBuffer resources on cleanup, and reduce xterm scrollback for non-interactive sessions

## 1.0.9

### Patch Changes

- b237a79: Fix planning session not starting by making sessionId optional in Zod validation schemas

## 1.0.8

### Patch Changes

- Add missing sessionId to planning and implementation message types

## 1.0.7

### Patch Changes

- a9c9963: Patch version bump

## 1.0.6

### Patch Changes

- 615a12b: support for git worktrees

## 1.0.5

### Patch Changes

- Fix cross-user session leakage by resetting Redux state on disconnect and adding UID verification

## 1.0.3

### Patch Changes

- 383d7f2: Resize terminal to match active viewer, fix rendering performance, and add settings shortcuts
  - Resize PTY to match whichever viewer (CLI, web, portal) is active via focus reporting, keystroke, and scroll fallbacks
  - Fix keystroke latency from listener accumulation by cleaning up listeners on session kill
  - Improve rendering with synchronous xterm writes and immediate screen buffer flush on idle-to-active transition
  - Change default share mode to read-write
  - Add 'l' key shortcut for login/logout in settings relay tab

## 1.0.2

### Patch Changes

- 50b1455: Redesign CLI auth success page with dark themed UI. Fix auth URL trailing slash issue.

## 1.0.1

### Patch Changes

- ac212b2: Update Firebase API key to restricted auth-only key for the new flaio-19b05 project.

## 1.0.0

### Major Changes

- 58848ac: Rebrand from agent-manager to Flaio. New CLI command: `flaio`. New domain: flaio.ai.

## 0.3.1

### Patch Changes

- 48705e5: Fix Gemini CLI compatibility and add dynamic driver discovery
  - Fix Gemini driver: use -p (print) / -i (interactive) flags, --resume latest instead of --continue, add --approval-mode plan for print mode
  - Thread driverName through relay protocol so ticket planning/implementation uses the agent selected in the web UI instead of hardcoding "claude"
  - Add relay_list_drivers protocol handler: respond with installed drivers for web app discovery
  - Add DEFAULT_DRIVER_NAME constant to eliminate magic strings

## 0.2.0-beta.1

### Patch Changes

- a2bfd53: Update relay URLs to charliesagents.app production domain

## 0.2.0-beta.0

### Minor Changes

- 48a23a2: Add relay client for remote web terminal access
  - Connect to a relay server for browser-based terminal sessions
  - End-to-end encryption (X25519 + AES-256-GCM) between CLI and browser
  - Remote directory browsing via relay_browse_dir handler
  - Configurable relay server URL via settings
  - Firebase authentication with automatic token refresh

## 0.1.2

### Patch Changes

- Fix alt-screen first-line hidden behind header by reserving 1 row for Ink's trailing newline. Read version from package.json instead of hardcoding. Add update check that shows a yellow notice in the status bar when a newer version is available on npm.

## 0.1.1

### Patch Changes

- Fix permission badge getting stuck and terminal header layout offset. Replace rigid status lock with self-healing permission-pending guard. Revert MemoizedLine React.memo that caused Ink layout miscounting.
