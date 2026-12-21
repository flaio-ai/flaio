import React from "react";
import { EventEmitter } from "node:events";
import { render, Text } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeHookEvent } from "../../agents/sideband/sideband-receiver.js";
import { agentActivityStore, recordAgentActivity, tickAgentActivityClock } from "../../store/agent-activity-store.js";
import { useAgentActivityClock, useAgentActivitySessions } from "./use-agent-activity.js";

class FakeStdout extends EventEmitter {
  columns = 40;
  rows = 10;
  isTTY = false;
  write(): boolean {
    return true;
  }
}

const sessionsRendered = vi.fn();
const clockRendered = vi.fn();

function SessionsProbe({ onRender }: { onRender: () => void }): React.ReactElement {
  const sessions = useAgentActivitySessions();
  onRender();
  return <Text>{Object.keys(sessions).length}</Text>;
}

function ClockProbe({ onRender }: { onRender: () => void }): React.ReactElement {
  const clock = useAgentActivityClock();
  onRender();
  return <Text>{clock}</Text>;
}

const renderCounts = () => ({ sessions: sessionsRendered.mock.calls.length, clock: clockRendered.mock.calls.length });

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));

let unmount: (() => void) | null = null;

afterEach(() => {
  unmount?.();
  unmount = null;
  agentActivityStore.setState({ sessions: {}, clock: 0 });
  sessionsRendered.mockClear();
  clockRendered.mockClear();
});

describe("agent activity hooks", () => {
  it("re-renders a sessions reader on subagent events but not on clock ticks", async () => {
    const instance = render(
      <>
        <SessionsProbe onRender={sessionsRendered} />
        <ClockProbe onRender={clockRendered} />
      </>,
      { stdout: new FakeStdout() as unknown as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false },
    );
    unmount = () => instance.unmount();
    await settle();
    const before = renderCounts();

    tickAgentActivityClock(5_000);
    await settle();
    expect(renderCounts().sessions).toBe(before.sessions);
    expect(renderCounts().clock).toBeGreaterThan(before.clock);

    recordAgentActivity("tab-1", normalizeHookEvent({ hook: "SubagentStart", agent_id: "a1", agent_type: "Explore" }), 6_000);
    await settle();
    expect(renderCounts().sessions).toBeGreaterThan(before.sessions);
  });
});
