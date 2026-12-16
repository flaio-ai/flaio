// The Team view (Alt+T): what needs you, and everyone's live sessions in the
// current workspace. Keyboard only: j/k move, Enter answers or opens, digits
// pick an option, y/n approve your own prompts, r replies, Esc goes back.

import React, { useEffect, useMemo, useRef, useState } from "react";
import { Box, Transform, useInput } from "ink";
import chalk from "chalk";
import { LIVE_SESSION_LIMITS, type AttentionAnswer } from "../../contracts/live-sessions.js";
import type { TeamState } from "../../relay/team/team-store.js";
import { answerForKey, canReplyWithText, type NeedsYouItem } from "../../relay/team/needs-you.js";
import { useLocalLive, useNeedsYou, useSessions, useTeamState } from "../hooks/use-team.js";
import { answerItem, endWatch, watchSession } from "../../relay/team/index.js";
import type { RemoteScreen, TranscriptLog } from "../../relay/team/remote-view.js";
import { buildLiveGroups } from "../team-rows.js";
import { buildTeamView, visibleWindow } from "../team-view-model.js";
import { composeLine, seg } from "../line.js";
import { WatchView } from "./watch-view.js";

const PLACEHOLDER = " ";

function Line({ text }: { text: string }): React.ReactElement {
  return (
    <Box height={1}>
      <Transform transform={() => text}>{PLACEHOLDER}</Transform>
    </Box>
  );
}

const STATUS_DOTS: Record<TeamState["status"], string> = {
  live: chalk.green("● live"),
  connecting: chalk.yellow("◐ connecting"),
  error: chalk.red("● offline"),
  off: chalk.gray("○ off"),
};

interface TeamViewProps {
  columns: number;
  rows: number;
  onClose: () => void;
  /** Switch the shell to one of this process's sessions. */
  onOpenLocal: (sessionId: string) => void;
  /** Fixed clock (captures, tests). */
  now?: number;
  /** Answer router (default: local session or the relay). */
  answer?: (item: NeedsYouItem, answer: AttentionAnswer) => void;
  /** Start a read-only watch (default: the Team connection). */
  watch?: typeof watchSession;
}

type Mode = { kind: "list" } | { kind: "reply"; item: NeedsYouItem; text: string };

/** Upper bound of the session entries (local plus streamed). */
function sessionsCountOf(local: number, streamed: number): number {
  return local + streamed;
}

export function TeamView({ columns, rows, onClose, onOpenLocal, now, answer: answerItemProp = answerItem, watch = watchSession }: TeamViewProps): React.ReactElement {
  const team = useTeamState();
  const local = useLocalLive();
  const sessions = useSessions();
  const needs = useNeedsYou();
  const [rawSelected, setSelected] = useState(0);
  const [mode, setModeState] = useState<Mode>({ kind: "list" });
  // Keys can arrive faster than renders: read and write the mode through a ref.
  const modeRef = useRef<Mode>(mode);
  const setMode = (next: Mode) => {
    modeRef.current = next;
    setModeState(next);
  };
  const [watching, setWatching] = useState<{ screen: RemoteScreen | null; transcript: TranscriptLog | null } | null>(null);
  const [clock, setClock] = useState(() => now ?? Date.now());

  // Relative times ("3m") move on their own.
  useEffect(() => {
    if (now !== undefined) return;
    const timer = setInterval(() => setClock(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [now]);

  // Leaving the view ends any watch.
  useEffect(() => () => endWatch(), []);

  // Keep the selection on an existing entry when the lists shrink.
  const selectableCount = needs.length + sessionsCountOf(sessions.length, team.sessions.length);
  const selected = Math.max(0, Math.min(rawSelected, selectableCount - 1));

  const groups = useMemo(
    () =>
      buildLiveGroups({
        local: sessions,
        localAttention: local.attention,
        localPlan: local.plan,
        team: team.sessions,
        myUid: team.myUid,
      }),
    [sessions, local.attention, local.plan, team.sessions, team.myUid],
  );

  const width = Math.max(20, columns);
  const model = useMemo(
    () =>
      buildTeamView({
        needs,
        answered: team.answered,
        pending: team.pending,
        groups,
        selected,
        width,
        now: now ?? clock,
        ...(team.error && team.sessions.length === 0 ? { emptyNote: "   Teammates' sessions are not available (see above)." } : {}),
      }),
    [needs, team.answered, team.pending, team.error, team.sessions.length, groups, selected, width, now, clock],
  );

  const current = model.selectables[selected] ?? null;

  useInput((input, key) => {
    if (team.watch) {
      if (key.escape || input === "q") {
        endWatch();
        setWatching(null);
      }
      return;
    }
    const reply = modeRef.current;
    if (reply.kind === "reply") {
      if (key.escape) {
        setMode({ kind: "list" });
        return;
      }
      if (key.return) {
        const text = reply.text.trim();
        if (text) answerItemProp(reply.item, { type: "text", text });
        setMode({ kind: "list" });
        return;
      }
      if (key.backspace || key.delete) {
        setMode({ ...reply, text: reply.text.slice(0, -1) });
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        const typed = input.replace(/[\r\n]/g, " ");
        if (reply.text.length + typed.length <= LIVE_SESSION_LIMITS.text) setMode({ ...reply, text: reply.text + typed });
      }
      return;
    }

    if (key.escape) {
      onClose();
      return;
    }
    if (input === "j" || key.downArrow) {
      setSelected((s) => Math.max(0, Math.min(model.selectables.length - 1, Math.min(s, model.selectables.length - 1) + 1)));
      return;
    }
    if (input === "k" || key.upArrow) {
      setSelected((s) => Math.max(0, Math.min(s, model.selectables.length - 1) - 1));
      return;
    }
    if (input === "g") {
      setSelected(0);
      return;
    }
    if (!current) return;

    if (current.kind === "need") {
      const item = current.item;
      const answer = answerForKey(item, input);
      if (answer) {
        answerItemProp(item, answer);
        return;
      }
      if ((input === "r" || key.return) && canReplyWithText(item)) {
        setMode({ kind: "reply", item, text: "" });
      }
      return;
    }

    if (key.return || input === "o") {
      const row = current.row;
      if (row.local) {
        onOpenLocal(row.sessionId);
        return;
      }
      if (row.remote) setWatching(watch(row.remote));
    }
  });

  const headerLeft = [
    seg(" Team", chalk.cyan.bold),
    seg(team.workspaceName ? ` · ${team.workspaceName}` : "", chalk.white),
  ];
  const people = groups.filter((g) => g.rows.length > 0).length;
  const sessionCount = groups.reduce((n, g) => n + g.rows.length, 0);
  const headerRight = [seg(`${people} ${people === 1 ? "person" : "people"} · ${sessionCount} live   `, chalk.dim), seg(STATUS_DOTS[team.status]), seg(" ")];

  if (team.watch) {
    return (
      <WatchView
        watch={team.watch}
        screen={watching?.screen ?? null}
        transcript={watching?.transcript ?? null}
        columns={columns}
        rows={rows}
      />
    );
  }

  const footerText =
    mode.kind === "reply"
      ? composeLine(
          [seg(` Reply to ${mode.item.owner === "you" ? "your" : `${mode.item.owner}'s`} ${mode.item.sessionLabel}: `, chalk.cyan), seg(mode.text), seg("▌", chalk.cyan)],
          width,
          [seg("enter send · esc cancel ", chalk.dim)],
        )
      : composeLine(
          [seg(" j/k", chalk.yellow), seg(" move  "), seg("enter", chalk.yellow), seg(" answer/open  "), seg("1-9", chalk.yellow), seg(" option  "), seg("y/n", chalk.yellow), seg(" approve  "), seg("r", chalk.yellow), seg(" reply  "), seg("esc", chalk.yellow), seg(" back")],
          width,
          [seg("Alt+T ", chalk.dim)],
        );

  const bodyHeight = Math.max(1, rows - 4);
  const [start, end] = visibleWindow(model.lines.length, model.selectedLine, bodyHeight);
  const body = model.lines.slice(start, end);

  return (
    <Box flexDirection="column" width={columns} height={rows} overflow="hidden">
      <Line text={composeLine(headerLeft, width, headerRight)} />
      <Line text={team.error ? composeLine([seg(` ${team.error}`, chalk.red)], width) : chalk.gray("─".repeat(width))} />
      <Box flexDirection="column" height={bodyHeight}>
        {body.map((line, i) => (
          <Line key={start + i} text={line.text} />
        ))}
      </Box>
      <Line text={chalk.gray("─".repeat(width))} />
      <Line text={footerText} />
    </Box>
  );
}
