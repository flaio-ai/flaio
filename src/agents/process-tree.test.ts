import { describe, expect, it } from "vitest";
import { getAllDrivers } from "./agent-registry.js";
import { cwdFromLsof, sameAgents } from "./agent-detector.js";
import {
  adoptableAgents,
  ancestorsOf,
  executableName,
  matchesAgentExecutable,
  parseProcessTable,
  type ProcessRow,
} from "./process-tree.js";
import { PS_COMMANDS, PS_EXECUTABLES } from "./__fixtures__/ps-host-tree.js";

const SELF_PID = 4242;
const rows = parseProcessTable(PS_EXECUTABLES, PS_COMMANDS);
const drivers = getAllDrivers();
const driverNamed = (name: string) => {
  const driver = drivers.find((d) => d.name === name);
  if (!driver) throw new Error(`no driver ${name}`);
  return driver;
};
const row = (pid: number): ProcessRow => {
  const found = rows.find((r) => r.pid === pid);
  if (!found) throw new Error(`no row ${pid}`);
  return found;
};
const adoptablePids = (table: readonly ProcessRow[], selfPid = SELF_PID) =>
  adoptableAgents(table, drivers, selfPid).map(({ row: r, driver }) => [r.pid, driver.name]);

describe("parseProcessTable", () => {
  it("joins executable and command by pid, keeping paths with spaces whole", () => {
    expect(row(49748)).toEqual({
      pid: 49748,
      ppid: 49747,
      executable: "/Users/dev/Library/Application Support/Claude/claude-code/2.1.353/0000/claude.app/Contents/MacOS/claude",
      command:
        "/Users/dev/Library/Application Support/Claude/claude-code/2.1.353/0000/claude.app/Contents/MacOS/claude --args-from-env",
    });
  });

  it("treats a missing or zero ppid as top-level and skips blank or malformed lines", () => {
    const table = parseProcessTable("  77 claude\n    1     0 /sbin/launchd\n\nnot a row\n", "77 claude --resume\n");
    expect(table).toEqual([
      { pid: 77, ppid: null, executable: "claude", command: "claude --resume" },
      { pid: 1, ppid: null, executable: "/sbin/launchd", command: "/sbin/launchd" },
    ]);
  });
});

describe("executableName", () => {
  it("returns the basename of a path", () => {
    expect(executableName("/Users/dev/.local/bin/claude")).toBe("claude");
    expect(executableName("claude")).toBe("claude");
  });
});

describe("matchesAgentExecutable", () => {
  const claude = driverNamed("claude");

  it("matches only when the program itself is the agent", () => {
    expect(matchesAgentExecutable(row(62620), claude)).toBe(true);
    expect(matchesAgentExecutable(row(49748), claude)).toBe(true);
  });

  it("ignores shells, helpers and plugin servers that only mention claude", () => {
    expect(matchesAgentExecutable(row(3257), claude)).toBe(false);
    expect(matchesAgentExecutable(row(3400), claude)).toBe(false);
    expect(matchesAgentExecutable(row(49747), claude)).toBe(false);
    expect(matchesAgentExecutable(row(48332), claude)).toBe(false);
  });

  it("matches node-run CLIs by their script name", () => {
    expect(matchesAgentExecutable(row(5000), driverNamed("gemini"))).toBe(true);
  });

  it("keeps the codex exclusions for the editor app-server", () => {
    expect(matchesAgentExecutable(row(5200), driverNamed("codex"))).toBe(false);
    expect(matchesAgentExecutable(row(5300), driverNamed("codex"))).toBe(true);
  });
});

describe("ancestorsOf", () => {
  const byPid = new Map(rows.map((r) => [r.pid, r] as const));

  it("walks parents up to the root", () => {
    expect(ancestorsOf(3300, byPid).map((r) => r.pid)).toEqual([3257, 62620, 880, 1]);
  });

  it("stops at an unknown parent", () => {
    expect(ancestorsOf(6000, byPid)).toEqual([]);
  });

  it("stops on a parent cycle", () => {
    const cyclic = new Map<number, ProcessRow>([
      [10, { pid: 10, ppid: 11, executable: "a", command: "a" }],
      [11, { pid: 11, ppid: 10, executable: "b", command: "b" }],
    ]);
    expect(ancestorsOf(10, cyclic).map((r) => r.pid)).toEqual([11]);
  });
});

describe("adoptableAgents", () => {
  it("lists only top-level external agents from the host tree", () => {
    expect(adoptablePids(rows)).toEqual([
      [62620, "claude"],
      [5000, "gemini"],
      [5300, "codex"],
      [6000, "claude"],
    ]);
  });

  it("drops subagents and claude -p started under another agent", () => {
    const pids = adoptablePids(rows).map(([pid]) => pid);
    expect(pids).not.toContain(3300);
    expect(pids).not.toContain(20200);
  });

  it("drops Claude Desktop's code sessions, which adopting would kill under the app", () => {
    expect(adoptablePids(rows).map(([pid]) => pid)).not.toContain(49748);
  });

  it("keeps an agent started from a terminal app that is not Claude Desktop", () => {
    const terminalTable: ProcessRow[] = [
      { pid: 800, ppid: 1, executable: "/Applications/iTerm.app/Contents/MacOS/iTerm2", command: "iTerm2" },
      { pid: 801, ppid: 800, executable: "-zsh", command: "-zsh" },
      { pid: 802, ppid: 801, executable: "claude", command: "claude" },
    ];
    expect(adoptablePids(terminalTable)).toEqual([[802, "claude"]]);
  });

  it("drops agents started by any Flaio process, with or without a tab", () => {
    const pids = adoptablePids(rows).map(([pid]) => pid);
    expect(pids).not.toContain(20005);
    expect(pids).not.toContain(79254);
  });

  it("drops descendants of this Flaio process even when it runs under node", () => {
    const devTable: ProcessRow[] = [
      { pid: 700, ppid: 1, executable: "node", command: "node /repo/dist/cli.js" },
      { pid: 701, ppid: 700, executable: "claude", command: "claude" },
    ];
    expect(adoptablePids(devTable, 700)).toEqual([]);
    expect(adoptablePids(devTable, 999)).toEqual([[701, "claude"]]);
  });
});

describe("cwdFromLsof", () => {
  it("reads the cwd entry", () => {
    expect(cwdFromLsof("p62620\nfcwd\nn/Users/dev/repo\n")).toBe("/Users/dev/repo");
  });

  it("returns null when lsof has no cwd", () => {
    expect(cwdFromLsof("p62620\n")).toBeNull();
    expect(cwdFromLsof("")).toBeNull();
  });
});

describe("sameAgents", () => {
  const agent = { pid: 1, driverName: "claude", displayName: "Claude", command: "claude", cwd: null };

  it("compares pid and driver in order", () => {
    expect(sameAgents([agent], [{ ...agent, cwd: "/x" }])).toBe(true);
    expect(sameAgents([agent], [{ ...agent, pid: 2 }])).toBe(false);
    expect(sameAgents([agent], [])).toBe(false);
  });
});
