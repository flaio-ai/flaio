# Flaio

Claude Code is one excellent agent. Flaio runs your team's agents, from any vendor: it shows what each one is doing, lets you reach them from anywhere, and turns tickets and pull-request events into agent work.

Flaio is a terminal app that sits next to the agent CLIs you already use (Claude Code, Codex, Gemini CLI, Copilot CLI, OpenCode). It does not replace them. Each agent runs in its own tab as a real terminal, on your machine, with your credentials.

![npm](https://img.shields.io/npm/v/flaio-cli)
![License](https://img.shields.io/badge/license-MIT-green)
![Node](https://img.shields.io/badge/node-%3E%3D22.22-brightgreen)

## Why use it next to an agent CLI

- **See every agent at once.** One screen lists all sessions with their state: running, waiting for input, or waiting for a permission. Agents you started outside Flaio are detected and can be adopted into a tab.
- **Reach agents when you are away from the terminal.** After `flaio login`, sessions are available in the Flaio web app ([flaio.ai](https://flaio.ai)), with terminal traffic end-to-end encrypted. Slack can carry permission requests and prompts. `flaio portal` attaches to a session from a second terminal.
- **Let tickets and pull requests start the work.** A logged-in CLI registers as a runner. The Flaio platform sends it jobs: plan a ticket, implement the approved plan, fix review comments, fix a failed CI run, review a pull request, apply review findings. The agent reports back through an MCP server instead of Flaio guessing from terminal output.

What Flaio does not do today is listed under [Roadmap](#roadmap).

## Supported agents

All five agents run as interactive tabs. Automation support differs, and the table reflects what the code does today.

| Agent                   | Tabs: start / resume / continue | Status detection                                                         | Ticket jobs                                                                                                                            | Pull request jobs                 |
| ----------------------- | ------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| Claude Code (`claude`)  | Yes                             | Hooks (installed automatically), terminal output as fallback             | Yes. One agent session is kept across a ticket's phases (resume, fork), with permission modes and the Flaio MCP tools                  | Review and fix                    |
| OpenCode (`opencode`)   | Yes                             | Terminal output                                                          | Yes, with the Flaio MCP tools and permission modes. A fresh session per job (no resume yet)                                            | Review only (headless, read-only) |
| Gemini CLI (`gemini`)   | Yes                             | Hooks (`flaio setup-hooks`), terminal title, terminal output as fallback | Not supported: the MCP server is not attached, so a job cannot report completion. The job flags are untested against a real Gemini CLI | No                                |
| Copilot CLI (`copilot`) | Yes                             | Hooks (installed from Settings, Agents), terminal output as fallback     | Not supported: no MCP server, no session resume                                                                                        | No                                |
| Codex CLI (`codex`)     | Yes                             | Terminal output                                                          | Not supported: no MCP server, no session resume                                                                                        | No                                |

"Terminal output" means Flaio infers the state from prompt characters, spinner characters and how long the terminal has been quiet. It is a heuristic. Hooks are more precise and also report the tool in use.

## Features

### Sessions

- Tabs backed by a real PTY ([node-pty](https://github.com/microsoft/node-pty)) and a headless terminal emulator ([xterm-headless](https://github.com/xtermjs/xterm.js)), rendered with [Ink](https://github.com/vadimdemedes/ink).
- Start a new session, resume one by id, or continue the most recent one in a directory.
- Sidebar layout on wide terminals (100 columns or more), compact tab bar on narrow ones.
- Mouse wheel and keyboard scrollback. Drag to select text in the agent pane; it is copied when you release the button.

### Adopting agents started elsewhere

Flaio scans for supported agent processes that it did not start. `Alt+A` lists them. Adopting one stops the external process and continues its most recent session in a managed tab.

### Claude Code sessions Flaio did not start

`flaio setup --global` makes every Claude Code session on the machine visible in Flaio, wherever it runs (a plain terminal, an IDE extension, the desktop app). It installs one Flaio hook per Claude Code event in your user settings, registers the `flaio` MCP server for your user, and starts `flaio daemon` as a launchd (macOS) or systemd (Linux) user service. It shows what it will change and asks first, writes a timestamped backup of your settings, and replaces older Flaio hooks; your own hooks stay as they are. `flaio setup --uninstall` removes it all again.

These sessions appear in Flaio as "observed": status, model, cost and a read-only view of the conversation. From the web you can answer their permission prompts and questions, and a reply to a question at the end of a turn wakes the idle session. When the daemon is not running, the hooks return at once and do nothing.

### Handing a task to another agent

`Alt+H` opens "Hand off to…" for the active session: pick an installed agent, a model, and whether the current session stops. Flaio asks the current agent for a handoff note (summary, done, remaining, files touched, decisions, open questions), or assembles one from the terminal, git and the ticket workspace when the agent is busy or does not answer. The new agent starts in the same directory with that note as its brief. A session that is waiting for a permission cannot be handed off.

### Team memory

After `flaio login`, notes your team approved on the Flaio platform reach your agents. Ticket agents and interactive Claude Code sessions get two MCP tools: `search_team_memory`, and `propose_memory`, which suggests a note that a teammate must approve on the platform before anyone else sees it. Interactive Claude Code sessions also start with the notes already delivered for the same directory, marked as reference material. Flaio writes nothing into `CLAUDE.md`, `AGENTS.md`, `GEMINI.md` or `~/.claude` for this. An agent can also propose a note for the product its work belongs to (scope `product`): the platform picks the product and applies your organisation's approval setting. Set `memory.enabled` to `false` to switch it off.

### Remote access

`flaio login` opens a browser to sign in and enables the relay connection. Your sessions then appear in the web app, where you can watch the terminal, type into it and start new sessions on your machine. Set `relay.defaultShareMode` to `read-only` to ignore remote input.

Terminal output and remote input are end-to-end encrypted by default (see [Security](#security)).

### Slack

The Slack connector posts one thread per session. Agent responses appear in the thread, permission requests wait for a reply of `allow` or `deny`, and a reply in the thread is sent to the agent as a prompt. Permission requests and tool results come from Claude Code hooks, so those need a Claude Code session.

Only Slack users you allow can drive a session. A reply from anyone else in the channel, including an `allow` or `deny`, is ignored: it never answers a permission request and never reaches the agent. That person gets one private notice (at most every 10 minutes) with their member ID, so you can add them if you meant to. Bot messages are always ignored. With no allowed users configured, Flaio ignores every reply and posts a setup hint to the channel when it connects.

Slack is the only messaging connector that is wired today.

### Portal

`flaio portal` connects a second terminal on the same machine to a session of the running app. It mirrors the screen, forwards input and supports scrolling. The main app shows `⇄` in the header while a portal is connected.

### Orchestrator (optional, off by default)

A pinned supervisor session on your own agent CLI that can see your other sessions, start, message and stop them, hand a task to another agent, and notify you. It is woken with one batched prompt when a session starts waiting, exits or stalls. It can also take a ticket you assign to it from the board and start that ticket's session. On its own it only starts sessions in directories you allow. It never answers another session's permission prompt, and logs everything it does. See [docs/orchestrator.md](docs/orchestrator.md).

### Tickets and jobs

Jobs come from the Flaio platform over the relay connection. For each ticket job the CLI:

1. Resolves the project directory, optionally in a dedicated git worktree and branch (see [Ticket branches](#ticket-branches)).
2. Writes the ticket context to `.flaio/ticket/brief.md` (kept out of commits through `.git/info/exclude`).
3. Starts the agent, or resumes the ticket's existing agent session, in the permission mode the job asks for, with the Flaio MCP server attached.
4. Forwards what the agent reports: plan, questions, decisions, progress, completion.
5. After a successful `implement`, `review_fixes` or `ci_fix` phase in a ticket worktree, pushes the ticket branch to `origin`, never with force. The agent commits; Flaio pushes. A push that cannot happen fails the job.

A job succeeds only when the agent calls `complete_phase`. An agent that sits idle past `agents.ticketIdleTimeoutMs` is reported as stuck, never as done.

Job kinds: `plan`, `revise_plan`, `implement`, `review_fixes`, `ci_fix`, `answer_resume`, `pr_review`, `pr_fix`.

### Ticket branches

A ticket's worktree is `.flaio/worktrees/<ticket id>`. Its branch is named by the ticket's key and title, for example `PAY-12-fix-login`, so its pull request links back to the ticket. A ticket without a key that is safe in a branch name (a GitHub issue's `#41`, or an older relay that sends none) gets `ticket/<id>`.

- A ticket keeps the branch it has, also when its key or title changes later.
- Flaio marks the branches it creates in the repository's `.git/config` (`branch.<name>.flaioTicket`). It pushes and deletes a key-named branch only when it carries the mark of that ticket.
- On another machine or in a fresh clone, the ticket continues the commits its earlier jobs pushed, which the relay remembers. A key-named branch on `origin` carries no mark, so the ticket continues on `ticket/<id>` there and leaves the key-named branch as it is.
- A branch of that name you made yourself, here or on `origin`, is never taken over: the ticket gets `ticket/<id>` instead.

### Pull request jobs

- `pr_review`: checks out the pull request head in a detached worktree, verifies the head commit, and runs the agent headless and read-only. The agent submits a structured review (verdict, findings with severity and confidence, things checked and found clean) through `submit_review`.
- `pr_fix`: the agent applies selected findings; Flaio then commits and pushes, never with force. Claude Code only.

Pull request code is treated as untrusted. The agent is started so that settings, hooks and MCP servers shipped in the pull request are not loaded, and the worktree is removed when the job ends.

Status: ticket and pull request jobs are covered by automated tests. Pull request jobs have not yet been proven end to end against live GitHub repositories.

### MCP server

`flaio mcp` is a stdio MCP server that Flaio attaches to job agents. Tools:

| Tool                 | Purpose                                                        |
| -------------------- | -------------------------------------------------------------- |
| `get_ticket_context` | Brief, current plan, decisions, progress notes, open questions |
| `submit_plan`        | Submit the implementation plan for review                      |
| `ask_question`       | Ask the humans; a blocking question parks the ticket           |
| `record_decision`    | Append to the ticket's decision log                            |
| `report_progress`    | Report a plan step as started, done, skipped or failed         |
| `complete_phase`     | End the phase with a result and summary                        |
| `submit_review`      | Deliver a pull request review (review jobs only)               |
| `search_team_memory` | Search the team's approved notes (ticket jobs and sessions)    |
| `propose_memory`     | Suggest a note for a human to approve                          |
| `ask_product`        | Pilot: ask about the product (ticket jobs and the orchestrator) |
| `create_ticket`      | Create a new ticket on the Flaio board                         |

Each session sees only the tools of its job type, and only the ones the Flaio that started it can serve: the team memory tools need the Flaio app with `memory.enabled` on and `create_ticket` needs it signed in, so the headless runner and a `flaio mcp` started by hand offer the ticket tools only. Calls are authenticated with a per-session token.

### Claude Code plugin

[`plugin/`](plugin/README.md) is a Claude Code plugin with the same MCP server, `/flaio:ticket <id>` to load a ticket into a session, `/flaio:handoff` to write a handoff note, and a Stop hook that asks for a handoff note before a ticket session ends.

### Sentry investigations (pilot)

`flaio investigate <sentry-issue-id>` has a Claude Code agent look into one Sentry issue of one of your products and saves a finding: likely cause, confidence, impact, evidence and what was not checked. "Cause unknown" is a valid answer. Run it inside a checkout of one of the product's repositories to let it read the code.

It works only when your Flaio server has the pilot switched on for your organisation, Sentry is attached to the product and you have contributor access. It needs Claude Code 2.1.355 or later on macOS or Linux, signed in through your subscription or through provider environment variables (`apiKeyHelper` and environment set in Claude Code settings files are not read). Nothing starts on its own.

The agent has no built-in tools: no shell, no file access, no git and no web. It can only use five Flaio tools: read the issue, read one of its events, search and read the committed code, and record the finding. It cannot read untracked files, `.env` files or key files. Flaio checks this when the agent starts and runs nothing otherwise.

Limits of that: the Claude Code process itself talks to your model provider, and no operating-system firewall is used. The error text (with secrets, email addresses and IP addresses removed where Flaio recognises them) and the code the agent reads go to that provider. Error text can be written by an attacker, so treat a finding as a lead to verify.

### Product agent (pilot)

`flaio product-agent --product <id>` (`--org <id>`, `--model <model>`) answers questions about one product while it runs. Ticket agents and the orchestrator of your teammates ask with the `ask_product` tool; on a terminal you can also type your own questions, and only those can produce proposals (a brief edit or a draft item) that a person accepts on the web.

It works only when your Flaio server has the pilot switched on for your organisation and you have contributor access to the product. It needs Claude Code 2.1.355 or later on macOS or Linux. It makes one short model call when it starts, to check that Claude Code is signed in and can be confined, and one run per question, on your subscription.

`ask_product` is offered only when your Flaio server says the product agent exists. It sends the question, not the product (the server picks it), waits up to 95 seconds, allows five questions an hour per session, and returns reference text with sources, never an approval. Flaio remembers that answer for up to 7 days (a yes or no and a time, in its config directory), so the orchestrator that starts before the connection has the tool from the second launch on.

Each run has no tools, no MCP server, none of your settings or memory files and an empty directory. It sees only the material the server built for that question. Nothing of the material or the answer is written to disk or logged by Flaio; a teammate's question is shown only on an interactive terminal. The material and the question go to your model provider.

### Headless runner

`flaio runner --once` runs exactly one job without the terminal UI and exits. It is meant for a throwaway container started by the Flaio platform: it reads `FLAIO_RUNNER_TOKEN`, `FLAIO_RELAY_URL` and `FLAIO_JOB_ID` from the environment, uses OpenCode, and only accepts `pr_review` jobs.

## Installation

### Prerequisites

- Node.js >= 22.22
- At least one supported agent CLI on your `PATH`: `claude`, `codex`, `gemini`, `copilot` or `opencode`

### Install from npm

```bash
npm install -g flaio-cli
flaio
```

### Install from source

```bash
git clone https://github.com/flaio-ai/flaio.git
cd flaio
npm install
npm run build
npm start        # or: npm run dev
```

## Quick start

1. Run `flaio`.
2. Press `Ctrl+T`, pick an agent and a working directory.
3. Press `Ctrl+T` again for a second agent. Switch with `Ctrl+N` / `Ctrl+P` or `Alt+1` to `Alt+9`.
4. Optional: run `flaio login` to reach the sessions from the web app and to receive jobs.

## Commands

| Command                            | What it does                                                                |
| ---------------------------------- | --------------------------------------------------------------------------- |
| `flaio`                            | Start the terminal UI                                                       |
| `flaio login` / `flaio logout`     | Sign in or out; enables or disables remote access                           |
| `flaio status`                     | Version, login state, workspace, relay settings, hook status, update        |
| `flaio workspace list`             | Your workspaces: Personal and your organizations (`*` = current); `--json`  |
| `flaio workspace use <workspace>`  | Switch workspace by id, name or `personal`                                  |
| `flaio workspace current`          | Show the current workspace; `--json`                                        |
| `flaio settings`                   | Print the settings (tokens masked)                                          |
| `flaio settings set <key> <value>` | Change a setting, for example `flaio settings set ui.showCost true`         |
| `flaio portal [sessionId]`         | Attach to a session of the running app; `--list` prints a table             |
| `flaio tickets list`               | List tickets; `--column`, `--search`, `--limit`, `--json`                   |
| `flaio tickets get <id>`           | Show one ticket; `--json`                                                   |
| `flaio tickets create --title <t>` | Create a ticket on the Flaio board; `--description`, `--description-file`, `--product`, `--board`, `--workspace`, `--json`. Asks for a product or board when there is a choice and a terminal |
| `flaio tickets update <id>`        | Update title, description, column, plan, working directory, agent, model    |
| `flaio setup-hooks`                | Install status hooks for Claude Code and Gemini CLI; `--check` reports only |
| `flaio setup --global`             | Show Claude Code sessions Flaio did not start (hooks, MCP, daemon service); `--uninstall` undoes it, `--dry-run` only shows the plan, `--yes` skips the question |
| `flaio daemon`                     | Run the observed-sessions daemon in the foreground (the service runs this)  |
| `flaio mcp`                        | Run the Flaio MCP server over stdio (started by agent CLIs)                 |
| `flaio investigate <issue-id>`     | Pilot: read-only investigation of a Sentry issue; `--product`, `--incident`, `--no-code`, `--show <id>` |
| `flaio product-agent --product <id>` | Pilot: answer questions about a product; `--org`, `--model`               |
| `flaio runner --once`              | Run one job headless and exit                                               |

The `tickets` and `workspace` commands need `flaio login`.

### Creating tickets

```bash
flaio tickets create --title "Fix the login redirect"
```

The ticket goes to the product of the current repository (GitHub remotes) and to that product's default external board (Jira, Linear or ClickUp). In a terminal Flaio asks when there are several products or boards and no default; with `--json` or without a terminal it never asks. `--board none` keeps the ticket in Flaio only. A ticket with no settled board is created in Flaio, where you choose one.

The answer names the ticket by its key (`PAY-12`) when the relay sent one. Name your branch `PAY-12-<short-slug>`, or put the key in the pull request title, and the pull request links to the ticket.

Every run creates a ticket. When no answer or a server error comes back, Flaio asks once more with the same `Idempotency-Key`, so the relay does not create a second one. If that fails too, check the board before you run it again. Creation is limited to 30 requests per user every 5 minutes, and needs a Flaio relay that has the ticket creation API.

Agents do the same with the `create_ticket` MCP tool: `title`, and optionally `description`, `acceptanceCriteria`, `productId` and `board`. It answers with the ticket id, its `key` when there is one, the board URL and `sync`: `pending` (goes to `board`), `needs_board` (created; a person chooses one of `boards` in Flaio) or `none` (stays in Flaio). It is offered while you are signed in, also to sessions Flaio did not start when the daemon serves them, and the agent asks for permission to use it. On a ticket, the new ticket goes to that ticket's product. When Flaio cannot tell it and the workspace has several products, nothing is created and the agent is asked to call again with `productId`. An agent that repeats a call whose outcome was unknown gets the ticket the first call created, for an hour, as long as the same Flaio process is running and the relay supports `Idempotency-Key`.

### Workspaces

A workspace is where this machine's work belongs: your personal workspace, or an organization you are a member of. `flaio workspace list` asks the Flaio relay for the organizations it has verified you belong to. `flaio workspace use Acme` (or the org id, or `personal`) stores the choice in `settings.json` under `workspace`. A name shared by two organizations is rejected; use the id from the list. A workspace not in the list is rejected.

The choice is sent as `workspaceId` when the CLI registers as a job runner, so jobs for that organization can reach it. The relay keeps an organization only while you are a verified member; otherwise, and on relays that predate workspaces, the runner counts as personal. The choice belongs to the account that made it: after signing in as someone else, Flaio uses that account's personal workspace. The status bar shows the current workspace (`◆ Acme`). A running TUI keeps its workspace until restarted.

## Keyboard shortcuts

### Sessions

| Key                    | Action                                       |
| ---------------------- | -------------------------------------------- |
| `Ctrl+T`               | New session                                  |
| `Ctrl+W`               | Close the active session                     |
| `Ctrl+N` / `Ctrl+Down` | Next session                                 |
| `Ctrl+P` / `Ctrl+Up`   | Previous session                             |
| `Alt+1` to `Alt+9`     | Jump to a session by number                  |
| `Alt+A`                | Adopt an agent started outside Flaio         |
| `Alt+H`                | Hand off the active session to another agent |

### Scrolling

| Key                                  | Action      |
| ------------------------------------ | ----------- |
| `PageUp` / `Shift+Up`     | Scroll up                        |
| `PageDown` / `Shift+Down` | Scroll down                      |
| Mouse wheel               | Scroll                           |
| Drag                      | Select text and copy it          |
| Double / triple click     | Select a word / a line and copy  |

### Panels

| Key      | Action                                        |
| -------- | --------------------------------------------- |
| `Ctrl+S` | Settings                                      |
| `Ctrl+B` | Toggle the sidebar                            |
| `Ctrl+G` | Help (`?` also works when no session is open) |
| `Alt+L`  | Show or hide the orchestrator activity feed   |
| `Esc`    | Close a panel or dialog                       |

### Application

| Key      | Action                                                 |
| -------- | ------------------------------------------------------ |
| `Ctrl+Q` | Quit and close all sessions                            |
| `Ctrl+C` | Sent to the agent; quits Flaio when no session is open |

On macOS, `Alt` is the Option key. Flaio recognises Option+1 to Option+9, Option+A, Option+H and Option+L on a US English layout, or set your terminal to send Option as Esc.

## Slack setup

1. Create an app at [api.slack.com/apps](https://api.slack.com/apps) ("From scratch").
2. Under **OAuth & Permissions**, add the bot token scopes `chat:write`, `channels:history` and `channels:read`. For a private channel also add `groups:history` and `groups:read`.
3. Install the app to your workspace and copy the bot token (`xoxb-...`).
4. Invite the bot to a channel (`/invite @YourBotName`) and copy the channel ID from the channel details.
5. Optional: enable **Socket Mode** and create an app-level token with `connections:write` (`xapp-...`). Without it, Flaio polls the threads.
6. In Flaio press `Ctrl+S`, enable Slack and enter the bot token, channel ID and, if you have one, the app token.
7. Add your Slack member ID under **Slack: Allowed User IDs** (in Slack: your profile, More, Copy member ID; it looks like `U012ABCDEF`). Separate several IDs with commas. From a terminal: `flaio settings set connectors.slack.allowedUserIds U012ABCDEF,U034GHIJKL`. Until at least one ID is set, Flaio posts to the channel but ignores every reply.

Flaio installs its Claude Code hooks in `~/.claude/settings.json` at startup and keeps your existing hooks.

## Configuration

Settings live in `~/.config/flaio/settings.json` (file mode `0600`) and are validated on load. Edit them with `Ctrl+S`, with `flaio settings set`, or by hand. Defaults:

```jsonc
{
  "ui": {
    "sidebarWidth": 24,
    "narrowBreakpoint": 100, // below this many columns: tab bar instead of sidebar
    "targetFps": 30,
    "showCost": false,
  },
  "connectors": {
    "slack": {
      "enabled": false,
      "botToken": "", // xoxb-...
      "appToken": "", // xapp-..., optional (Socket Mode)
      "channelId": "",
      "pollInterval": 2000, // ms
      "timeout": 300000, // ms to wait for a permission reply
      "allowedUserIds": [], // Slack member IDs that may send prompts and answer permissions; empty = ignore all replies
    },
  },
  "agents": {
    "statusCheckInterval": 1000, // ms
    "detectorInterval": 5000, // ms between scans for agents started elsewhere
    "models": {}, // per-agent model list override, e.g. { "opencode": [{ "id": "...", "displayName": "..." }] }
    "ticketIdleTimeoutMs": 1200000, // idle time before a job is reported stuck
    "maxConcurrentJobs": 2,
    "ticketRetentionDays": 14, // 0 = keep ticket worktrees forever
  },
  "relay": {
    "enabled": false, // set by flaio login / logout
    "autoConnect": true,
    "defaultShareMode": "read-write", // or "read-only"
    "maxReplayBufferKB": 100,
    "e2eEncryption": true,
    "relayUrl": "wss://api.flaio.ai",
    "authUrl": "https://flaio.ai/auth/cli",
    "sendSessionSummaries": true, // see Security
    "allowTeammateTextAnswers": false, // teammates may answer your agents' questions with free text, not only the offered choices
    "shareTerminalWithTeam": true, // teammates may watch your session terminals read-only
    "machineName": "", // optional name for this machine in the web app; FLAIO_MACHINE_NAME overrides it
  },
  "worktree": {
    "planning": false,
    "interactivePlanning": false,
    "implementation": true,
  },
  "telemetry": {
    "enabled": true,
    "crashReports": true,
  },
  "memory": {
    "enabled": true, // team memory tools and notes for agents
  },
  "orchestrator": {
    "enabled": false, // off by default: it spends your tokens. See docs/orchestrator.md
    "driver": "claude",
    "allowedDirs": [], // where it may start sessions
    "wakeOn": ["session_waiting_input", "session_waiting_permission", "session_exited", "session_stuck", "phase_complete"],
    "dailyWakeLimit": 50,
  },
}
```

`relay.authToken` and `relay.refreshToken` are written by `flaio login` and cannot be set with `flaio settings set`.

### Endpoint overrides (development)

`FLAIO_RELAY_URL`, `FLAIO_AUTH_URL` and `FLAIO_TOKEN_URL` point the CLI at another relay, login page or token endpoint (`npm run dev:local` sets the first two to localhost). They must use `wss://` / `https://`; `ws://` and `http://` are accepted only for `localhost`, `127.0.0.1` and `::1`. Whenever an endpoint is not the default, Flaio shows a warning in the terminal UI, `flaio status` and `flaio login`. The generic names `RELAY_URL`, `AUTH_URL` and `CLI_TOKEN_URL` are ignored.

`FLAIO_RELAY_URL` is the same variable the headless runner (`flaio runner --once`) reads for its relay, so setting it in a shell affects both the terminal UI and any runner started from that shell.

## Telemetry

Flaio sends usage events (PostHog) and crash reports (Sentry). Usage events are keyed by a hash of machine details until you log in, then by your Flaio user id.

Turn them off with environment variables:

```bash
FLAIO_TELEMETRY=off        # usage events
FLAIO_CRASH_REPORTS=off    # crash reports
```

or in the settings:

```bash
flaio settings set telemetry.enabled false
flaio settings set telemetry.crashReports false
```

## Security

- **Agents run locally.** Flaio starts the agent CLIs on your machine with your own logins. The exception is the headless runner, which runs where the platform starts it and only reviews pull requests.
- **End-to-end encrypted terminal traffic.** Each shared session gets an ECDH P-256 key pair and a random AES-256-GCM content key. For each viewer, the content key is wrapped with a key derived from the ECDH shared secret through HKDF-SHA256 with a random salt. Terminal output and remote input are encrypted with the content key using a fresh 12-byte nonce per message. The relay forwards ciphertext. If encryption is on and key setup fails, output is dropped, not sent in plaintext. `relay.e2eEncryption` can be turned off, which sends terminal data readable by the relay.
- **What is not end-to-end encrypted.** Session metadata (status, model, cost and context figures) and ticket and job messages (briefs, plans, questions, progress, reviews) are sent to the Flaio platform over TLS, because the platform stores and displays them.
- **Session summaries.** When a session in an organisation's repository ends, Flaio sends the platform a summary for the team dashboard: driver, model, repository, the last segment of the working directory, start and end time, cost and line counts when the agent reports them, ticket, exit code, how it ended and what started it. No prompt, no file names, no terminal content. Each summary carries a random id created with the session. Set `relay.sendSessionSummaries` to `false` to switch it off.
- **Local files.** The settings file contains your relay tokens and is created with mode `0600`. Per-job MCP tokens and configuration are written to a private temporary directory.
- **Pull request code is untrusted.** See [Pull request jobs](#pull-request-jobs).

## Roadmap

Planned, not available today:

- Scheduled runs and platform events (CI, pull requests) for the orchestrator
- A dashboard for team leads

Also not available today: Discord and Telegram connectors, and ticket jobs for Codex, Copilot CLI and Gemini CLI.

## Contributing

Issues and pull requests are welcome.

```bash
npm run dev          # run from source
npm test
npm run lint
npm run type-check
```

Releases use [changesets](https://github.com/changesets/changesets): add one with `npm run changeset` when a change affects users of the package.

To add an agent, extend `BaseDriver` in `src/agents/drivers/` and register it in `src/agents/agent-registry.ts`. Override `ticketCapabilities` only for what the agent CLI really supports.

## License

MIT. See [LICENSE](LICENSE).
