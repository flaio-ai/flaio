import React from "react";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "ink";
import type { AttentionAnswer } from "../../contracts/live-sessions.js";
import { stripAnsi } from "../../strip-ansi.js";
import type { NeedsYouItem } from "../../relay/team/needs-you.js";
import { attention, teamSession } from "../../relay/team/team-fixtures.js";
import { resetTeamStore, teamStore } from "../../relay/team/team-store.js";
import type { TeamSession } from "../../relay/team/team-session.js";
import { TeamView } from "./team-view.js";

class FakeStdout extends EventEmitter {
  columns = 110;
  rows = 30;
  isTTY = true;
  last = "";
  write(data: string): boolean {
    this.last = data;
    return true;
  }
}

class FakeStdin extends EventEmitter {
  isTTY = true;
  private queue: string[] = [];
  setEncoding(): void {}
  setRawMode(): void {}
  resume(): void {}
  pause(): void {}
  ref(): void {}
  unref(): void {}
  read(): string | null {
    return this.queue.shift() ?? null;
  }
  press(data: string): void {
    this.queue.push(data);
    this.emit("readable");
  }
}

const settle = (check: () => void): Promise<void> => vi.waitFor(check, { timeout: 5000, interval: 10 });

let unmount: (() => void) | null = null;
afterEach(() => {
  unmount?.();
  unmount = null;
  resetTeamStore();
});

function mount() {
  const stdout = new FakeStdout();
  const stdin = new FakeStdin();
  const answers: { item: NeedsYouItem; answer: AttentionAnswer }[] = [];
  const watched: TeamSession[] = [];
  let closed = 0;
  const app = render(
    <TeamView
      columns={110}
      rows={28}
      now={10 * 60_000}
      onClose={() => closed++}
      onOpenLocal={() => {}}
      answer={(item, answer) => answers.push({ item, answer })}
      watch={(session) => {
        watched.push(session);
        return null;
      }}
    />,
    { stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, debug: true, exitOnCtrlC: false, patchConsole: false },
  );
  unmount = () => app.unmount();
  return { stdout, stdin, answers, watched, closed: () => closed, frame: () => stripAnsi(stdout.last) };
}

function seed() {
  teamStore.setState({
    status: "live",
    workspaceName: "Acme",
    myUid: "u-me",
    sessions: [
      teamSession("t1", { attention: [attention("q1", { text: "Ship the migration now?", options: ["Now", "After the demo"] })] }),
      teamSession("t2", { ownerUid: "u-ben", ownerName: "Ben Ode", cwd: "/ben/api", status: "waiting_permission", currentTool: "Bash", attention: [attention("a1", { kind: "approval", text: "Bash: rm -rf dist", createdAt: 2_000 })] }),
    ],
  });
}

describe("TeamView", () => {
  it("shows needs-you items and teammates' sessions by person", async () => {
    seed();
    const { frame } = mount();
    await settle(() => expect(frame()).toContain("Team · Acme"));
    expect(frame()).toContain("? Ship the migration now?");
    expect(frame()).toContain("1 Now   2 After the demo   r reply");
    expect(frame()).toContain("Ana Ruiz · 1 session");
    expect(frame()).toContain("Ben Ode · 1 session");
    // Ben's permission prompt is his alone: not in Needs you, still on his Live now row.
    expect(frame()).not.toContain("Bash: rm -rf dist");
    expect(frame()).toContain("permission: Bash");
    expect(frame()).toContain("NEEDS YOU 1");
    expect(frame()).toContain("● live");
  });

  it("answers with a digit, ignores keys that do not fit, replies with text", async () => {
    seed();
    const { stdin, answers, frame } = mount();
    await settle(() => expect(frame()).toContain("Ship the migration"));
    stdin.press("2");
    await settle(() => expect(answers).toHaveLength(1));
    expect(answers[0]?.answer).toEqual({ type: "option", option: "After the demo" });

    // y means nothing for a question
    stdin.press("y");
    await settle(() => expect(frame()).toContain("1 Now"));
    expect(answers).toHaveLength(1);

    stdin.press("r");
    await settle(() => expect(frame()).toContain("Reply to Ana Ruiz's web-app"));
    for (const ch of "after lunch") stdin.press(ch);
    await settle(() => expect(frame()).toContain("after lunch"));
    stdin.press("\r");
    await settle(() => expect(answers).toHaveLength(2));
    expect(answers[1]?.answer).toEqual({ type: "text", text: "after lunch" });
  });

  it("opens a teammate's session read-only with Enter, and Esc closes the view", async () => {
    seed();
    const { stdin, watched, frame, closed } = mount();
    await settle(() => expect(frame()).toContain("Ana Ruiz"));
    stdin.press("j");
    await settle(() => expect(frame()).toMatch(/›\s+web-app/));
    stdin.press("\r");
    await settle(() => expect(watched).toHaveLength(1));
    expect(watched[0]?.sessionId).toBe("t1");
    stdin.press("\x1b");
    await settle(() => expect(closed()).toBe(1));
  });

  it("says when nothing needs you and the stream is refused", async () => {
    teamStore.setState({ status: "live", workspaceName: "Acme", error: "You are not a member of this workspace (flaio workspace use …)" });
    const { frame } = mount();
    await settle(() => expect(frame()).toContain("Nothing needs you right now."));
    expect(frame()).toContain("not a member");
  });
});

describe("observed conversation", () => {
  it("wraps by word and keeps the last lines that fit", async () => {
    const { transcriptLines, wrapWords } = await import("../watch-view-model.js");
    expect(wrapWords("the quick brown fox jumps", 10)).toEqual(["the quick", "brown fox", "jumps"]);
    expect(wrapWords("averyveryverylongword", 5)).toEqual(["avery"]);
    const lines = transcriptLines(
      [
        { id: "1", role: "user", text: "first", at: 1 },
        { id: "2", role: "assistant", text: "second answer", at: 2 },
      ],
      40,
      3,
    ).map(stripAnsi);
    expect(lines).toEqual([" agent", " second answer", ""]);
  });
});
