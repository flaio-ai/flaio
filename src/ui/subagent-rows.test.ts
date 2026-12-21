import chalk from "chalk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import stringWidth from "string-width";
import type { AgentActivity } from "../contracts/agent-activity.js";
import { stripAnsi } from "../strip-ansi.js";
import { IO_PULSE_STYLES, isPulsing, subagentRowLine, subagentRowLines, subjectLabel } from "./subagent-rows.js";

const agent = (patch: Partial<AgentActivity> = {}): AgentActivity => ({
  id: "a1",
  parentSessionId: "tab-1",
  type: "Explore",
  state: "working",
  calls: 4,
  errors: 0,
  lastTool: "Read",
  lastSubject: "/work/app/src/agents/process-tree.ts",
  lastIo: "read",
  startedAt: 1_000,
  endedAt: null,
  lastEventAt: 1_000,
  pulseUntil: null,
  recentCalls: [],
  ...patch,
});

const level = chalk.level;
beforeAll(() => {
  chalk.level = 3;
});
afterAll(() => {
  chalk.level = level;
});

describe("subjectLabel", () => {
  it("shows the file name of a path and a command as it is", () => {
    expect(subjectLabel("/work/app/src/a.ts")).toBe("a.ts");
    expect(subjectLabel("src/a.ts")).toBe("a.ts");
    expect(subjectLabel("npm test")).toBe("npm test");
  });

  it("shows n/a when the subject is unknown", () => {
    expect(subjectLabel(null)).toBe("n/a");
  });
});

describe("subagentRowLine", () => {
  it("shows state, type, last tool, subject and call count in the given width", () => {
    const line = subagentRowLine(agent(), 30, 0);
    expect(stripAnsi(line)).toBe("● Explore Read process-tree… 4");
    expect(stringWidth(stripAnsi(line))).toBe(30);
  });

  it("renders unknown type, tool and subject as n/a", () => {
    const line = stripAnsi(subagentRowLine(agent({ type: null, lastTool: null, lastSubject: null, calls: 0 }), 30, 0));
    expect(line).toMatch(/^● n\/a n\/a n\/a\s+0$/);
  });

  it.each([
    ["blocked", "■"],
    ["done", "✓"],
    ["failed", "✗"],
    ["idle", "○"],
  ] as const)("marks a %s agent with %s", (state, glyph) => {
    expect(stripAnsi(subagentRowLine(agent({ state }), 30, 0)).startsWith(glyph)).toBe(true);
  });

  it("pulses the tool blue for a read and yellow for a write, only until pulseUntil", () => {
    const read = subagentRowLine(agent({ pulseUntil: 2_000 }), 40, 1_500);
    const write = subagentRowLine(agent({ pulseUntil: 2_000, lastIo: "write", lastTool: "Edit" }), 40, 1_500);
    const faded = subagentRowLine(agent({ pulseUntil: 2_000 }), 40, 2_000);
    expect(read).toContain(chalk.hex("#3B82F6")("Read"));
    expect(write).toContain(chalk.yellow("Edit"));
    expect(faded).not.toContain(chalk.hex("#3B82F6")("Read"));
    expect(IO_PULSE_STYLES.read("Read")).toBe(chalk.hex("#3B82F6")("Read"));
    expect(isPulsing({ pulseUntil: null }, 0)).toBe(false);
  });

  it("does not pulse a tool whose read/write is unknown", () => {
    const line = subagentRowLine(agent({ pulseUntil: 2_000, lastIo: null, lastTool: "WebFetch" }), 40, 1_500);
    expect(line).not.toContain(chalk.yellow("WebFetch"));
    expect(line).not.toContain(chalk.hex("#3B82F6")("WebFetch"));
  });
});

describe("subagentRowLines", () => {
  it("lists every agent up to the limit", () => {
    expect(subagentRowLines([agent({ id: "a" }), agent({ id: "b" })], 30, 0)).toHaveLength(2);
    expect(subagentRowLines([], 30, 0)).toEqual([]);
  });

  it("folds the rest into a +N more line past the limit", () => {
    const agents = ["a", "b", "c", "d", "e", "f"].map((id) => agent({ id }));
    const lines = subagentRowLines(agents, 30, 0, 4).map(stripAnsi);
    expect(lines).toHaveLength(4);
    expect(lines.at(-1)?.trim()).toBe("+3 more");
  });

  it("shows blocked and working agents before finished ones, so active agents are never folded away", () => {
    const agents = [
      agent({ id: "d1", type: "d1", state: "done", startedAt: 1 }),
      agent({ id: "d2", type: "d2", state: "done", startedAt: 2 }),
      agent({ id: "f1", type: "f1", state: "failed", startedAt: 3 }),
      agent({ id: "w1", type: "w1", state: "working", startedAt: 5 }),
      agent({ id: "w2", type: "w2", state: "working", startedAt: 4 }),
      agent({ id: "b1", type: "b1", state: "blocked", startedAt: 6 }),
    ];
    const lines = subagentRowLines(agents, 30, 0, 4).map((line) => stripAnsi(line).trim().split(" ")[1]);
    expect(lines).toEqual(["b1", "w2", "w1", "more"]);
    expect(agents.map((a) => a.id)).toEqual(["d1", "d2", "f1", "w1", "w2", "b1"]);
  });
});
