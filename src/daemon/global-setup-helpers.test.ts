// Pure helpers behind `flaio setup --global` / `--uninstall`.
import { describe, expect, it } from "vitest";
import { eventChanges, splitHookEntries, splitHookEntry } from "./global-setup.js";
import { commandOutput, isMcpRemoveFailure } from "./setup-command.js";

const FLAIO = "/Users/u/.config/flaio/hooks/relay-hook.sh Stop";
const USER = "/Users/u/bin/my-guard.sh";

describe("splitHookEntry", () => {
  it("keeps the user's part of an entry that mixes both", () => {
    const entry = { matcher: "Bash", hooks: [{ type: "command", command: FLAIO }, { type: "command", command: USER }] };
    expect(splitHookEntry(entry)).toEqual({
      kept: [{ matcher: "Bash", hooks: [{ type: "command", command: USER }] }],
      removed: [FLAIO],
    });
  });

  it("handles the old flat format", () => {
    expect(splitHookEntry({ type: "command", command: FLAIO })).toEqual({ kept: [], removed: [FLAIO] });
    expect(splitHookEntry({ type: "command", command: USER })).toEqual({ kept: [{ type: "command", command: USER }], removed: [] });
  });

  it("keeps malformed entries untouched", () => {
    expect(splitHookEntry("text")).toEqual({ kept: ["text"], removed: [] });
    expect(splitHookEntry(null)).toEqual({ kept: [null], removed: [] });
    expect(splitHookEntry({ matcher: "" })).toEqual({ kept: [{ matcher: "" }], removed: [] });
  });

  it("drops an entry left with no hooks", () => {
    expect(splitHookEntry({ hooks: [{ type: "command", command: FLAIO }] })).toEqual({ kept: [], removed: [FLAIO] });
  });
});

describe("splitHookEntries", () => {
  it("keeps order and collects every removed command, duplicates included", () => {
    const entries = [{ hooks: [{ command: FLAIO }] }, { hooks: [{ command: USER }] }, { hooks: [{ command: FLAIO }] }];
    expect(splitHookEntries(entries)).toEqual({ kept: [{ hooks: [{ command: USER }] }], removed: [FLAIO, FLAIO] });
  });

  it("an empty list stays empty", () => {
    expect(splitHookEntries([])).toEqual({ kept: [], removed: [] });
  });
});

describe("eventChanges", () => {
  it("lists removals, then additions", () => {
    expect(eventChanges("Stop", ["old"], ["new"])).toEqual(["Stop: remove old", "Stop: add new"]);
  });

  it("reports duplicates only when nothing else is removed", () => {
    expect(eventChanges("Stop", ["a", "a", "a"], ["a"])).toEqual(["Stop: remove 2 duplicate Flaio hook(s)"]);
    expect(eventChanges("Stop", ["a", "a", "b"], ["c"])).toEqual(["Stop: remove a", "Stop: remove a", "Stop: remove b", "Stop: add c"]);
  });

  it("nothing before or after: no lines", () => {
    expect(eventChanges("Stop", [], [])).toEqual([]);
  });
});

describe("commandOutput", () => {
  it("prefers stderr, then stdout, trimmed", () => {
    expect(commandOutput({ code: 1, stdout: "out", stderr: " err \n" })).toBe("err");
    expect(commandOutput({ code: 1, stdout: " out ", stderr: "" })).toBe("out");
  });

  it("falls back to the exit code when nothing was printed", () => {
    expect(commandOutput({ code: 127, stdout: "  ", stderr: "" })).toBe("exit 127");
  });
});

describe("isMcpRemoveFailure", () => {
  it("a failed removal is a failure", () => {
    expect(isMcpRemoveFailure({ code: 1, stdout: "", stderr: "permission denied" })).toBe(true);
  });

  it("success, or a server that is not there, is not", () => {
    expect(isMcpRemoveFailure({ code: 0, stdout: "", stderr: "" })).toBe(false);
    expect(isMcpRemoveFailure({ code: 1, stdout: "", stderr: 'No MCP server found with name: "flaio"' })).toBe(false);
    expect(isMcpRemoveFailure({ code: 1, stdout: "Server not found", stderr: "" })).toBe(false);
  });
});
