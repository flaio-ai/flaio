# flaio

## 1.9.0

### Minor Changes

- cbb853a: Pilot: ticket agents and the orchestrator get an `ask_product` tool when your Flaio server has the product agent switched on. It asks one question about the product the work belongs to and returns reference information with sources and dates. It is information, never an approval.
- 9098e01: Create tickets on the Flaio board: `flaio tickets create` from the terminal, and the `create_ticket` MCP tool for agents. A new ticket goes to the product of the repository and its default external board; the terminal asks when there is a choice to make.
- e5d6ce2: Cloud runner: when the runner image names the model provider's base URL, the agent reaches the provider through a forwarder on the loopback interface. The provider key stays in the runner's memory.
- 90795fc: Ticket branches are named by the ticket's key and title (`PAY-12-fix-login`) when the relay sends a key, and reported to the relay as soon as the worktree exists, so pull requests link back to their ticket. Tickets that already have a branch keep it, and a branch you made yourself is never taken over. On another machine or in a fresh clone, a ticket continues on its branch when the relay reports the last commit Flaio pushed there, the branch still contains it and it is not merged yet, so an open pull request gets the new commits; otherwise it continues the pushed commits on `ticket/<id>`. A ticket whose worktree is created while `origin` cannot be reached also uses `ticket/<id>`. `flaio tickets create` and `create_ticket` return the ticket's key, and repeat a request once with the same `Idempotency-Key` when no answer or a server error comes back.
- 82f7d4c: The orchestrator can take tickets from the board. Choose "Orchestrator" when you start a ticket on flaio.ai and this machine's orchestrator is told about it and starts the ticket's session itself, to plan first or to implement. If the orchestrator is off, busy, or does not start the ticket within 15 minutes, a plan session starts instead and the board says why.
- 0e76f60: Pilot: `flaio product-agent --product <id>` answers questions about one of your products from the material Flaio holds for it, with each question run by a Claude Code agent that has no tools. It runs only when your Flaio server has the pilot switched on for your organisation, needs contributor access to the product and Claude Code 2.1.355 or later on macOS or Linux, and uses your Claude subscription.
- 9d22423: Agents can now propose product-level notes: `propose_memory` takes `scope: "product"` for what is true across a product's repositories (domain rules, contracts between services, product decisions). Flaio picks the product from the session's work, and your organisation's approval setting applies. On a Flaio platform that does not support it yet, the agent is told to use a repo note.
- f39c203: Pilot: `flaio investigate <sentry-issue-id>` has a read-only Claude Code agent look into a Sentry issue of one of your products and saves a finding (likely cause, confidence, impact, evidence, what was not checked). It runs only when your Flaio server has the pilot switched on for your organisation, with Sentry attached to the product, and needs Claude Code 2.1.355 or later on macOS or Linux.

### Patch Changes

- e7f4bcb: The background daemon now restarts itself onto the new version after Flaio is updated.

## 1.8.1

### Patch Changes

- 0adc359: The Standalone Agents list now shows only top-level agent sessions you started yourself. Subagents, `claude -p` runs, Bash-tool shells, plugin and MCP servers, Claude Desktop code sessions, and agents that Flaio started no longer appear as agents to adopt.
- fa13d4d: Web viewers of a session now get an exact snapshot of the agent's terminal when they open it, instead of the last 100 KB of raw output. Full-screen agents keep their input bar and stay scrollable, and live output that arrives during the replay can no longer land in the middle of it. On a slow connection that had to drop live output, viewers get a fresh snapshot once the connection catches up instead of a garbled screen.
- baa9866: The sidebar now shows one row per Claude Code subagent under its session: its type, state, call count and last tool with what it touched, with a short blue (read) or yellow (write) pulse on each call. A one-line band above the panes lists what needs you (permission prompts, questions, blocked subagents) and then what is working. Unknown values show as `n/a`.
- 99e8ae5: Ticket agents can now push their own ticket branch without a prompt. Opening a pull request still asks you, since the platform opens the ticket's own. Every ticket job, including those where Flaio does not push, now has these denied outright: force pushes, pushes to main or master, refspec pushes and remote branch deletes, `--all`, `--mirror` and `--prune` pushes, merging a pull request, marking one ready, changing its base, and `gh api`. Flaio still pushes the branch when a phase completes.

## 1.8.0

### Minor Changes

- 83127b4: Machines now report their OS and architecture, plus an optional name (`relay.machineName` in settings, or `FLAIO_MACHINE_NAME`), so the web app can tell them apart. Sessions reported by the background daemon now say which machine they run on.

### Patch Changes

- 52ceca0: Update dependencies, including chalk 6 and string-width 9.
- b7606d1: A Claude Code session no longer shows as exited after `/resume` (or `/clear`) inside it: its status keeps following the resumed conversation. Session statuses also update faster: a change of detail (thinking, tool use, writing) reaches the sidebar and the web at once, and a turn that ends without a hook is noticed sooner.

## 1.7.5

### Patch Changes

- 6f1f4f4: Cmd+Backspace deletes the line in the agent's prompt in Warp too. Warp sends it to full-screen apps as a plain Backspace, so Flaio now turns on the kitty keyboard protocol in terminals that support it, and converts the keys back to the plain bytes the agents expect (Cmd+Backspace becomes Ctrl+U).

## 1.7.4

### Patch Changes

- d6e6f1a: Running `flaio setup --global` again while the background daemon is running now restarts it on macOS instead of leaving it stopped.

## 1.7.3

### Patch Changes

- 1b228ba: `flaio setup --global` now writes absolute, lasting paths for the background daemon, the user MCP server and the hooks, so the daemon starts under launchd and systemd for global npm installs (nvm, Homebrew, fnm, Volta and others). Setup checks that the daemon actually started and warns if it did not. Running setup through npx or from a temp folder now skips the service with instructions instead of writing a path that disappears. Also removes a Sentry warning printed on every command.

## 1.7.2

### Patch Changes

- 9fb0842: Security hardening.
- a3f3787: Security hardening.
- c747462: Security hardening.

## 1.7.1

### Patch Changes

- 29bb87f: Stop the screen flashing while an agent prints: Flaio now writes only the rows that changed instead of erasing and redrawing the whole screen on every update.

## 1.7.0

### Minor Changes

- cb94c16: Team memory usage tracking: a new `cite_team_memory` MCP tool lets agents say which team notes changed what they did (pre-allowed, like search). Notes returned by `search_team_memory` (local or relay answers) and citations are reported to the platform in batches (`cli_memory_usage`), so each session shows the notes it used. The team memory prompt asks agents to cite notes they acted on.
- 3208c7e: Automatic session summaries: when your organisation turns session summaries on, a finished session (at least five minutes, or one with a commit, and not handed off) asks its own agent for a five-line summary from its local transcript, with a timeout and a git-facts fallback, and sends it with the session summary. Flaio stores it as a team note. The transcript never leaves your machine.
- fb2606b: Team notes in agent prompts are layered (repository, product, team, organisation) with their kind, and private team notes are marked and never reused for another session. Agents are asked to add notes (live at once unless the organisation requires approval; propose_memory takes a kind and a visibility and says whether the note is live or pending) and to cite the notes that changed what they did. Each session header shows "Context: N loaded · M used", and Alt+K lists the notes. In Claude Code sessions Flaio did not start (`flaio setup --global`), search_team_memory, propose_memory and cite_team_memory now work through the flaio daemon.
- dbd8c45: See and answer Claude Code sessions Flaio did not start. `flaio setup --global` installs one Flaio hook per Claude Code event in your user settings (with a timestamped backup; old code-relay and duplicate Flaio hooks, and the old global `npx tsx` hooks, are replaced), registers the user-scope `flaio` MCP server and starts `flaio daemon` as a launchd / systemd user service. The daemon reports those sessions to Flaio as "observed": status, model, cost, a read-only conversation view, and what they need from you. Permission prompts and AskUserQuestion can be answered from the web, and a reply to a question at the end of a turn wakes the idle session. `flaio setup --uninstall` removes it all again and leaves your own hooks alone.

  Fixes: hook timeouts were written in milliseconds (Claude Code reads seconds, so 310000 meant about 86 hours); they are now 600 and 10 and old values are repaired. A `claude` started by hand inside a Flaio tab no longer writes its events into that tab's status. Installing the per-app hooks into empty Claude settings no longer crashes.

- 8b21cee: Sessions now report what they need from you: questions and permission prompts (with the question text and options) are sent to the platform, and an answer from the web is typed into the agent or approves/denies the prompt. The orchestrator also reports its plan (one step per session it starts, with each step's status).
- 8cca121: Team view in the TUI (Alt+T): "Needs you" lists open questions and permission prompts from your sessions and your teammates' questions, answerable from the keyboard (digits pick an option, y/n approve your own prompts, r replies), with who answered each one. "Live now" lists every live session in the current workspace by person, with orchestrators' plans, and opens a teammate's session read-only (end-to-end encrypted sessions included; nothing typed is sent). The status bar counts what needs you. The orchestrator's plan now shows in the sidebar tree: progress on the ◎ row, each ↳ step's status and title, and closed steps under it. Sessions send the current workspace when they register, and read-only viewers receive the session key but their input is refused.

### Patch Changes

- 757cca4: A second Flaio process on the same machine no longer takes over the first one's hook socket. It uses its own socket next to it, and on exit it removes only the socket it created. Before this, starting a second `flaio` cut the first one's agents off from Flaio's MCP tools ("Invalid or expired Flaio MCP session token") and from hook events.
- 39005ff: Team view: a teammate's permission prompt no longer appears under "Needs you" (only its owner can approve it; it still shows on their Live now row as "permission: Bash"). Their questions, CI failures and stuck agents stay listed, as on the web home. The Needs you count and the status bar badge match the listed items. When nobody in the workspace has a live session, or the workspace stream is refused, the view shows one empty-state line.
- 5426972: Session ids now carry a random per-process tag (`session-1-a1b2c3`), so two people running Flaio no longer register the same id on the relay and replace each other's sessions. A session whose id the relay refuses stays local instead of retrying.

## 1.6.0

### Minor Changes

- cd9d556: The orchestrator and the sessions it starts are now easy to tell apart. In the TUI the orchestrator is marked `◎` in its row, tab and header, the sessions it started sit under it marked `↳`, job sessions are marked `»`, and the header of the active session says who started it. Sessions also report their role (orchestrator, worker, interactive), parent orchestrator, job, ticket, driver and runner when they register with the relay, so the web app can show the orchestrator with its sessions nested under it. Older relays ignore the new fields.

### Patch Changes

- 8c44a5e: Team memory: agents are now asked to propose what they learned (at most two short notes per session) with `propose_memory`, so the team's Knowledge page on the Flaio platform fills up. Notes still need a teammate's approval before any agent sees them.

## 1.5.1

### Patch Changes

- 26a5cfb: Select text by dragging in the agent pane, without holding Shift: the selection stays on the text while output scrolls, never includes the sidebar, and is copied when the button is released (double click selects a word, triple click a line). Ctrl+U and Ctrl+D now reach the agent instead of scrolling, so Cmd+Backspace deletes the line in the prompt again; scroll with the wheel, PageUp/PageDown or Shift+Up/Down.

## 1.5.0

### Minor Changes

- 94d2a48: Workspaces: `flaio workspace list` shows Personal and the organizations you belong to (from the relay's new `GET /api/workspaces`), `flaio workspace use <id|name|personal>` stores the choice in `settings.json` (`workspace`), and `flaio workspace current` prints it. Ambiguous names and workspaces you do not belong to are rejected. The runner sends the chosen organization as an optional `workspaceId` on `cli_runner_register`; no value means personal, and older relays ignore it. `flaio status` and the TUI status bar show the current workspace.
- 9e8a4e9: Slack connector: only allowlisted Slack users can drive a session. New setting `connectors.slack.allowedUserIds` (Settings, "Slack: Allowed User IDs"). Replies from anyone else in the channel, including `allow`/`deny`, no longer approve tool permissions or reach the agent as prompts; they get one private notice with their member ID, rate-limited. Bot messages stay ignored. With no IDs configured the connector fails closed: it ignores every reply and posts a setup hint when it connects. Existing Slack setups must add their member ID to keep replying from Slack.

## 1.4.1

### Patch Changes

- 7bde11f: Stay signed in across long runs, sleep and outages.

  - Flaio processes (the TUI, `flaio mcp`, one-off commands) share sign-in tokens through the config file, so one process refreshing no longer signs the others out.
  - When the laptop wakes up, Flaio reconnects and renews its sign-in straight away instead of waiting for timeouts.
  - The hourly token refresh happens in the background and no longer drops the remote connection.
  - If a session really has expired, the status bar says so and Ctrl+L signs in again from inside Flaio; `flaio login` in any terminal works too. Either way the running sessions stay open. A notice also goes to your connected chat.
  - `flaio logout` now ends the session on the server as well.

## 1.4.0

### Minor Changes

- a112618: Hand a session's task to another agent. Alt+H opens "Hand off to…" for the active session: pick an installed agent, a model, and whether the current session stops. Flaio asks the current agent for a handoff note (summary, done, remaining, files, decisions, open questions), or assembles one from the terminal, git and the ticket workspace when the agent is busy or does not answer, and starts the new agent in the same directory with that note as its brief. The orchestrator can do the same through the `handoff_session` tool.
- a403c8a: Add the orchestrator (off by default): a pinned supervisor agent session that can see and control your other sessions. When `orchestrator.enabled` is true, Flaio starts one "Orchestrator" session on your own agent CLI with tools to list, read, start, message and stop sessions and to notify you. It is woken with one batched prompt when a session starts waiting, exits or stalls, or a ticket phase completes, up to `orchestrator.dailyWakeLimit` times a day. It can start sessions only inside `orchestrator.allowedDirs`, never answers another session's permission prompt, and every action is logged to `~/.config/flaio/orchestrator/activity.jsonl`. Standing instructions go in `~/.config/flaio/orchestrator.md`.

  The sidebar now shows an overview row per session (agent, folder, status, current activity), pins the orchestrator first, and has an orchestrator activity feed (Alt+L).

- 6895a9a: Team memory: notes your team approved on the Flaio platform now reach your agents. Agents get two tools from the Flaio MCP server, `search_team_memory` (reads the notes delivered for the session's repository first, then asks the platform) and `propose_memory` (suggests a note; a teammate approves it on the platform before anyone else sees it). Ticket agents have both tools. Ordinary interactive Claude Code sessions get them too while the CLI is connected to the platform, and start with the notes already delivered for the same directory as clearly marked reference material in the system prompt, inside a size budget. Notes that arrive after a session has started are reached through `search_team_memory`; running sessions are never restarted. Flaio writes nothing into `CLAUDE.md`, `AGENTS.md`, `GEMINI.md` or `~/.claude` for this. Other drivers' own sessions are unchanged for now. Set `memory.enabled` to `false` in the settings file to switch team memory off.

### Patch Changes

- b6daf31: Fixes where the new features meet. Session summaries now carry a unique id per session, so the summaries of one Flaio run no longer overwrite those of an earlier run on the platform. A ticket session that Flaio closes after its phase completed is reported as completed, a session whose task was handed to another agent as handed off, and sessions still open when you quit Flaio get their summary too. Agents are only offered Flaio tools that can work where they run: the team memory tools are no longer offered by the headless runner or a `flaio mcp` started by hand, where they failed, nor while `memory.enabled` is off. Ticket agents can call `search_team_memory` without a permission prompt; `propose_memory` still asks.
- fbace85: Remove the non-functional Discord and Telegram connector settings. Neither connector was ever wired up, so enabling them did nothing; the settings fields, config schema entries and status-bar icons are gone, and Slack is the only connector. Existing settings files that still contain `connectors.discord` or `connectors.telegram` keep loading — those keys are ignored. Also fix `flaio tickets update --agent` help to list all registered agent drivers.
- 0211a81: Send a session summary to the Flaio platform when an agent session ends, so a team dashboard can show what agents delivered. The summary has identifiers and numbers only (driver, model, repository, the last segment of the working directory, start and end time, cost and line counts when the agent reports them, ticket, exit code, outcome, and what started the session): no prompt, no file names, no terminal content. It is sent only while the relay is connected and only for sessions whose repository the platform detected as belonging to an organisation. Set `relay.sendSessionSummaries` to `false` in the settings file to switch it off.
- df1a364: Ticket jobs now get their work to the remote: after a successful `implement`, `review_fixes` or `ci_fix` phase the runner pushes the ticket branch to `origin` (never a force push) and reports the pushed commit as `gitContext.headSha` in `cli_phase_complete`. A push that cannot happen fails the job with the reason instead of reporting success, and uncommitted changes to tracked files fail the job rather than being left behind silently. Before a job starts in an existing ticket worktree the branch is fetched and fast-forwarded; a diverged branch fails the job without touching local commits. Ticket agents are told to commit and leave the push to Flaio, and they start with an allow-list (Flaio MCP tools, read and search tools, git read and commit commands) so routine steps no longer wait on permission prompts.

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
