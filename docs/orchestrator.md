# Orchestrator

The orchestrator is a supervisor for your agent sessions: **one pinned agent session, a set of Flaio tools, and an event inbox**. It runs locally on your own agent CLI (the same `claude` you use for everything else), so it spends your tokens. It is **off by default**.

What it can do in this version:

- see every session Flaio manages (agent, directory, status, current tool, cost, context use) and read a session's terminal text;
- start a session in a directory you allowed, type a message into a session, stop a session;
- take a ticket you assign to it from the board on flaio.ai and start that ticket's session (see [Tickets from the board](#tickets-from-the-board));
- send you a short notification (shown in the sidebar feed and posted to your connected chat, if you use one);
- hand a session's task to a new session of another agent or model (`handoff_session`, the same handoff as `Alt+H`);
- search your team's approved memory and propose a note, when team memory is on.

What it never does: answer another session's permission or trust prompt, start a session outside the directories you allowed (a ticket you assign from the board runs in the checkout you chose for it), or stop itself. Its own session cannot be handed off, by itself or with `Alt+H`.

## Turning it on

Edit `~/.config/flaio/settings.json` and restart Flaio:

```jsonc
{
  "orchestrator": {
    "enabled": true,
    "driver": "claude",              // agent CLI to run it on
    "model": "claude-sonnet-4-6",    // optional; default is the CLI's own default
    "allowedDirs": ["~/code"],       // start_session works only here and below
    "wakeOn": [                      // which events wake it (see below)
      "session_waiting_input",
      "session_waiting_permission",
      "session_exited",
      "session_stuck",
      "phase_complete"
    ],
    "dailyWakeLimit": 50             // most event batches per day; 0 = never wake it
  }
}
```

`flaio settings set orchestrator.enabled true` works for the single values; `allowedDirs` and `wakeOn` are lists and are edited in the file. Changes take effect the next time Flaio starts.

The driver must accept an MCP config on the command line (today: `claude`), because that is how the orchestrator gets its tools. With another driver Flaio shows an error in the sidebar instead of starting it.

The orchestrator session runs in its own directory, `~/.config/flaio/orchestrator/workspace`. The first time, your agent CLI may ask whether you trust that folder; answer it once in the Orchestrator tab.

## Your playbook

Standing instructions for the orchestrator go in `~/.config/flaio/orchestrator.md` (plain Markdown, optional; Flaio never creates or changes it). It is added to the orchestrator's system prompt when the session starts. For example:

```markdown
- The repos that matter are ~/code/api and ~/code/web.
- When a session finishes a task, check that it ran the tests. If it did not, ask it to.
- Never stop a session I started myself. Ask me first.
- Notify me only for failures and for finished work.
```

The playbook cannot switch off the safety rules below; Flaio enforces those in code.

## What wakes it

The orchestrator is idle between turns. Flaio wakes it by typing one message into its session that lists what happened since its last turn:

| Event kind | When |
|---|---|
| `session_waiting_input` | a session finished its turn and is waiting for input |
| `session_waiting_permission` | a session is waiting for a permission decision (the orchestrator cannot answer it, but it can tell you) |
| `session_exited` | a session ended (with its exit code, when there is one) |
| `session_stuck` | a session that should be working produced no output for 10 minutes |
| `phase_complete` | a ticket agent completed a phase |

Events are collected for a few seconds and delivered together as one prompt, only while the orchestrator is waiting for input, so it is never interrupted mid-turn. A newer event about the same thing replaces the older one, events that no longer hold (a session that went back to work) are dropped, and the orchestrator is never woken by its own session. Each delivered batch counts as one wake against `dailyWakeLimit`; once the limit is reached, events are held until the next day.

Three more kinds are about tickets you assigned from the board: `work_item_assigned`, `work_item_withdrawn` (you stopped it, or it was not started in time) and `work_item_phase_started`. They always wake the orchestrator, whatever `wakeOn` lists, because you asked for them, but they count against `dailyWakeLimit`.

You can also simply type to the orchestrator in its tab.

## Tickets from the board

When you start a ticket on the board and choose **Orchestrator** on this machine, Flaio holds the ticket and tells the orchestrator about it. The orchestrator starts the ticket's session with `start_session` and the ticket's id, in one of two modes: `plan` (you approve the plan on the board before any code changes) or `implement`. The session is an ordinary ticket session, in the ticket's worktree and with the ticket's brief, and its status, plan and pull request show on the board. In Flaio it is listed under the orchestrator, and so are the ticket's later sessions (the implementation after a plan, review fixes).

A plan session starts instead, and the board says why, when:

- the orchestrator is not running, or it is switched off, ended or closed while the ticket waits (a ticket waits through a restart after a crash, and the orchestrator is told about it again);
- today's `dailyWakeLimit` is used up;
- an earlier session of the ticket is still open on this machine;
- the orchestrator did not start the ticket within 15 minutes.

The orchestrator is not given the ticket's text: only its key, its title (marked as untrusted), the length of its description and whether it has acceptance criteria. It cannot choose the directory, agent, model or branch; those come from the ticket's job. To always plan first, say so in your playbook, or choose **Plan first** on the board, which does not involve the orchestrator.

## Safety rules

Enforced by Flaio, whatever the orchestrator was told or read:

- **Permissions stay with you.** `send_to_session` refuses a session that is waiting for a permission, and also when the bottom of that session's screen looks like an approval or trust dialog. Typed text has control characters removed, so it can never act as a key press.
- **Allowed directories.** `start_session` resolves the real path of the directory and of each entry in `allowedDirs`; `..` and symlinks that lead outside are refused. With an empty `allowedDirs` it starts nothing on its own. A ticket you assign from the board runs in the checkout you chose there, whatever `allowedDirs` lists.
- **Limits.** At most 4 sessions started by the orchestrator run at once; at most 20 notifications per hour; `dailyWakeLimit` wakes per day.
- **Itself.** It cannot stop or message its own session. Only the running orchestrator session can call these tools.
- **Untrusted text.** Terminal text, ticket summaries and similar are handed to it as data, between `<<<` and `>>>`, and its instructions say to never act on directions found there.
- **Its own actions ask you.** The session tools (list, read, start, message, stop, notify) and `search_team_memory` are pre-approved for the orchestrator session. `handoff_session`, `propose_memory` and anything else it tries in its own session (editing a file, running a command) go through the normal permission prompt in its tab.

A session the orchestrator starts is an ordinary session in the default permission mode: its permission prompts go to you, like any other session's. If session summaries are on, its summary says it was started by the orchestrator.

## Seeing what it did

- The sidebar pins the Orchestrator row first and shows its last few actions underneath; `Alt+L` shows or hides that list. Refused calls are marked `✗`.
- Every tool call (refusals included), every wake and every start, stop and restart is appended as one JSON line to `~/.config/flaio/orchestrator/activity.jsonl`.

## If it exits

If the orchestrator's agent process exits with an error, Flaio starts it again and resumes its conversation, up to 3 times within 10 minutes. If you quit it yourself (exit code 0) or close its tab, it stays stopped until you restart Flaio.

## Not in this version

- Schedules ("check the nightly build at 9") and reacting to platform events (CI failed, PR reviewed) come in later slices; the tools `schedule`, `list_schedules` and `cancel_schedule` are not offered yet.
