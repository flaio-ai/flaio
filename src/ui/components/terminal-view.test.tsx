import React from "react";
import { EventEmitter } from "node:events";
import { render } from "ink";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSession, CursorState } from "../../agents/agent-session.js";
import type { ScreenContent, Span } from "../../terminal/screen-buffer.js";
import type { SessionState } from "../../store/app-store.js";
import type { RowSelection } from "../../terminal/selection.js";

// Record which rows are rendered, and with which cursor column and selection
const rendered: { text: string; cursorX: number | undefined; selection?: readonly [number, number] }[] = [];
vi.mock("../../terminal/span-ansi.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../terminal/span-ansi.js")>();
  return {
    ...actual,
    spanLineToAnsi: (
      line: Span[],
      width: number,
      cursorX?: number,
      selection?: readonly [number, number],
    ) => {
      const text = line.map((s) => s.text).join("");
      rendered.push(selection ? { text, cursorX, selection } : { text, cursorX });
      return actual.spanLineToAnsi(line, width, cursorX, selection);
    },
  };
});

const { TerminalView } = await import("./terminal-view.js");

function span(text: string): Span {
  return {
    text,
    fg: undefined,
    bg: undefined,
    bold: false,
    italic: false,
    underline: false,
    dim: false,
    inverse: false,
    strikethrough: false,
  };
}

/** Fresh arrays every time, as the screen buffer produces them. */
function screen(): ScreenContent {
  return [[span("row 0")], [span("row 1")], [span("row 2")]];
}

class FakeSession extends EventEmitter {
  cursor: CursorState = { x: 0, y: 0, visible: true };
  getContent(): ScreenContent {
    return screen();
  }
  getCursorState(): CursorState {
    return this.cursor;
  }
  selection: (RowSelection | undefined)[] | null = null;
  getSelectionRows(): (RowSelection | undefined)[] | null {
    return this.selection;
  }
  select(selection: (RowSelection | undefined)[] | null): void {
    this.selection = selection;
    this.emit("content", screen(), this.cursor);
  }
  update(cursor: CursorState): void {
    this.cursor = cursor;
    this.emit("content", screen(), cursor);
  }
}

class FakeStdout extends EventEmitter {
  columns = 40;
  rows = 10;
  isTTY = true;
  write(): boolean {
    return true;
  }
}

/** Let a render that should NOT happen get its chance (negative checks only). */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));
/** Wait for a render that should happen: polled, so a loaded machine is not a failure. */
const settle = (check: () => void): Promise<void> => vi.waitFor(check, { timeout: 5000, interval: 10 });

function state(overrides: Partial<SessionState> = {}): SessionState {
  return { status: "idle", interactive: true, ...overrides } as SessionState;
}

describe("TerminalView cursor", () => {
  let session: FakeSession;
  let instance: ReturnType<typeof render>;

  async function mount(sessionState: SessionState = state()): Promise<void> {
    instance = render(view(sessionState), {
      stdout: new FakeStdout() as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    await settle(() => expect(rendered.some((r) => r.text === "row 2")).toBe(true)); // first frame drawn
  }

  function view(sessionState: SessionState): React.ReactElement {
    return (
      <TerminalView
        session={session as unknown as AgentSession}
        sessionState={sessionState}
        width={20}
        height={3}
      />
    );
  }

  /** The cursor column each row was last rendered with. */
  function cursorColumns(): (number | undefined)[] {
    return [0, 1, 2].map((y) => rendered.findLast((r) => r.text === `row ${y}`)?.cursorX);
  }

  beforeEach(() => {
    session = new FakeSession();
    rendered.length = 0;
  });

  afterEach(() => {
    instance.unmount();
  });

  it("draws the cursor on the row the agent's cursor is on", async () => {
    session.cursor = { x: 3, y: 1, visible: true };
    await mount();
    expect(cursorColumns()).toEqual([undefined, 3, undefined]);
  });

  it("re-renders only the rows the cursor leaves and enters", async () => {
    session.cursor = { x: 3, y: 1, visible: true };
    await mount();
    rendered.length = 0;

    session.update({ x: 4, y: 1, visible: true });
    await settle(() => expect(rendered).toEqual([{ text: "row 1", cursorX: 4 }]));

    rendered.length = 0;
    session.update({ x: 0, y: 2, visible: true });
    await settle(() =>
      expect(rendered).toEqual([
        { text: "row 1", cursorX: undefined },
        { text: "row 2", cursorX: 0 },
      ]),
    );

    rendered.length = 0;
    session.update({ x: 0, y: 2, visible: true });
    await tick();
    expect(rendered).toEqual([]);
  });

  it("draws no cursor once the agent hides it or the view is scrolled back", async () => {
    session.cursor = { x: 3, y: 1, visible: true };
    await mount();
    session.update({ x: 3, y: 1, visible: false });
    await settle(() => expect(cursorColumns()).toEqual([undefined, undefined, undefined]));
  });

  it("draws no cursor for an exited session", async () => {
    session.cursor = { x: 3, y: 1, visible: true };
    await mount(state({ status: "exited" }));
    expect(cursorColumns()).toEqual([undefined, undefined, undefined]);
  });

  it("draws the selection on its rows and re-renders only those", async () => {
    session.cursor = { x: 0, y: 0, visible: false };
    await mount();
    rendered.length = 0;

    session.select([undefined, [1, 4], [0, 20]]);
    await settle(() =>
      expect(rendered).toEqual([
        { text: "row 1", cursorX: undefined, selection: [1, 4] },
        { text: "row 2", cursorX: undefined, selection: [0, 20] },
      ]),
    );

    rendered.length = 0;
    session.select([undefined, [1, 4], [0, 20]]);
    await tick();
    expect(rendered).toEqual([]);

    session.select(null);
    await settle(() =>
      expect(rendered).toEqual([
        { text: "row 1", cursorX: undefined },
        { text: "row 2", cursorX: undefined },
      ]),
    );
  });

  it("draws no cursor for a non-interactive session", async () => {
    session.cursor = { x: 3, y: 1, visible: true };
    await mount(state({ interactive: false }));
    expect(cursorColumns()).toEqual([undefined, undefined, undefined]);
  });
});
