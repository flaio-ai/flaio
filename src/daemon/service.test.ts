import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandResult, RunCommand } from "./global-setup.js";
import { commandFailure, installService, serviceFilePath, uninstallService } from "./service.js";

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

function tempHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-service-"));
  homes.push(home);
  return home;
}

const ok: CommandResult = { code: 0, stdout: "", stderr: "" };

const notLoaded: CommandResult = { code: 113, stdout: "", stderr: "Could not find service" };

/** A list of results is given out in order; its last one repeats. */
function recorder(results: Record<string, CommandResult | Error | CommandResult[]> = {}): { run: RunCommand; calls: string[] } {
  const calls: string[] = [];
  const run: RunCommand = async (cmd, args) => {
    const line = [cmd, ...args].join(" ");
    calls.push(line);
    const key = Object.keys(results).find((k) => line.startsWith(k));
    const entry = key ? results[key] : ok;
    const result = Array.isArray(entry) ? (entry.length > 1 ? entry.shift() : entry[0]) : entry;
    if (result instanceof Error) throw result;
    return result ?? ok;
  };
  return { run, calls };
}

const ctx = (home: string, run: RunCommand) => ({ home, run, uid: 501, pathEnv: "/usr/bin", flaio: { command: "/bin/flaio", args: [] } });

describe("commandFailure", () => {
  it("is empty for a successful command", () => {
    expect(commandFailure("x", ok)).toEqual([]);
  });

  it("uses stderr, else stdout, trimmed", () => {
    expect(commandFailure("launchctl bootstrap", { code: 5, stdout: "out", stderr: " boom \n" })).toEqual(["launchctl bootstrap failed: boom"]);
    expect(commandFailure("systemctl enable", { code: 1, stdout: " out ", stderr: "" })).toEqual(["systemctl enable failed: out"]);
  });

  it("names a missing command, else the exit code, when there is no output", () => {
    expect(commandFailure("systemctl enable", { code: 127, stdout: "", stderr: "" })).toEqual(["systemctl enable failed: command not found"]);
    expect(commandFailure("systemctl enable", { code: 3, stdout: "", stderr: " " })).toEqual(["systemctl enable failed: exit 3"]);
  });
});

describe("installService", () => {
  it("launchd: writes the plist, reloads the agent and reports a failed bootstrap", async () => {
    const home = tempHome();
    const { run, calls } = recorder({ "launchctl bootout": new Error("not loaded"), "launchctl print": notLoaded, "launchctl bootstrap": { code: 1, stdout: "", stderr: "denied" } });
    const result = await installService(ctx(home, run), "launchd");
    expect(result.filePath).toBe(serviceFilePath("launchd", home));
    expect(fs.existsSync(result.filePath ?? "")).toBe(true);
    expect(calls).toEqual(["launchctl bootout gui/501/ai.flaio.daemon", "launchctl print gui/501/ai.flaio.daemon", `launchctl bootstrap gui/501 ${result.filePath}`]);
    expect(result.warnings).toEqual(["launchctl bootstrap failed: denied"]);
  });

  it("systemd: reloads, enables and restarts; no warnings when all succeed", async () => {
    const home = tempHome();
    const { run, calls } = recorder({
      "systemctl --user show": { code: 0, stdout: "ActiveState=active\nSubState=running\nExecMainStatus=0\n", stderr: "" },
    });
    const result = await installService(ctx(home, run), "systemd");
    expect(calls).toEqual([
      "systemctl --user daemon-reload",
      "systemctl --user enable --now flaio-daemon.service",
      "systemctl --user restart flaio-daemon.service",
      "systemctl --user show -p ActiveState,SubState,ExecMainStatus flaio-daemon.service",
    ]);
    expect(result.warnings).toEqual([]);
  });

  it("launchd: warns when the started daemon keeps exiting (a path launchd cannot run)", async () => {
    const home = tempHome();
    const { run, calls } = recorder({
      "launchctl print": [notLoaded, { code: 0, stdout: "\tstate = spawn scheduled\n\tlast exit code = 78: EX_CONFIG\n", stderr: "" }],
    });
    const result = await installService(ctx(home, run), "launchd");
    expect(calls.filter((c) => c.startsWith("launchctl print"))).toHaveLength(1 + 3);
    expect(result.warnings).toEqual([
      `The flaio daemon did not start (exit code 78 (EX_CONFIG)). See ${path.join(home, ".config", "flaio", "logs", "daemon.log")}.`,
    ]);
  });

  it("launchd: no warning once the daemon runs", async () => {
    const home = tempHome();
    const { run, calls } = recorder({ "launchctl print": [notLoaded, { code: 0, stdout: "\tstate = running\n\t\tstate = active\n", stderr: "" }] });
    const result = await installService(ctx(home, run), "launchd");
    expect(calls.filter((c) => c.startsWith("launchctl print"))).toHaveLength(1 + 1);
    expect(result.warnings).toEqual([]);
  });

  it("systemd: warns when the unit keeps restarting after failures", async () => {
    const home = tempHome();
    const { run } = recorder({
      "systemctl --user show": { code: 0, stdout: "ActiveState=activating\nSubState=auto-restart\nExecMainStatus=203\n", stderr: "" },
    });
    const result = await installService(ctx(home, run), "systemd");
    expect(result.warnings).toEqual([
      "The flaio daemon did not start (systemd reports activating/auto-restart, exit status 203). See journalctl --user -u flaio-daemon.service.",
    ]);
  });

  it("systemd: reports reload and enable failures in order and skips the restart", async () => {
    const home = tempHome();
    const { run, calls } = recorder({
      "systemctl --user daemon-reload": { code: 1, stdout: "", stderr: "r" },
      "systemctl --user enable": { code: 1, stdout: "", stderr: "e" },
    });
    const result = await installService(ctx(home, run), "systemd");
    expect(calls).not.toContain("systemctl --user restart flaio-daemon.service");
    expect(result.warnings).toEqual(["systemctl daemon-reload failed: r", "systemctl enable failed: e"]);
  });

  it("unsupported: writes nothing and explains", async () => {
    const home = tempHome();
    const { run, calls } = recorder();
    const result = await installService(ctx(home, run), "unsupported");
    expect(result.filePath).toBeNull();
    expect(calls).toEqual([]);
    expect(result.warnings[0]).toMatch(/No user service manager supported/);
  });
});

describe("uninstallService", () => {
  it("stops the service and removes its file", async () => {
    const home = tempHome();
    const { run } = recorder();
    const installed = await installService(ctx(home, run), "systemd");
    const removed = await uninstallService(ctx(home, run), "systemd");
    expect(removed.filePath).toBe(installed.filePath);
    expect(fs.existsSync(installed.filePath ?? "")).toBe(false);
  });
});
