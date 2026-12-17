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

function recorder(results: Record<string, CommandResult | Error> = {}): { run: RunCommand; calls: string[] } {
  const calls: string[] = [];
  const run: RunCommand = async (cmd, args) => {
    const line = [cmd, ...args].join(" ");
    calls.push(line);
    const key = Object.keys(results).find((k) => line.startsWith(k));
    const result = key ? results[key] : ok;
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
});

describe("installService", () => {
  it("launchd: writes the plist, reloads the agent and reports a failed bootstrap", async () => {
    const home = tempHome();
    const { run, calls } = recorder({ "launchctl bootout": new Error("not loaded"), "launchctl bootstrap": { code: 5, stdout: "", stderr: "denied" } });
    const result = await installService(ctx(home, run), "launchd");
    expect(result.filePath).toBe(serviceFilePath("launchd", home));
    expect(fs.existsSync(result.filePath ?? "")).toBe(true);
    expect(calls).toEqual(["launchctl bootout gui/501/ai.flaio.daemon", `launchctl bootstrap gui/501 ${result.filePath}`]);
    expect(result.warnings).toEqual(["launchctl bootstrap failed: denied"]);
  });

  it("systemd: reloads, enables and restarts; no warnings when all succeed", async () => {
    const home = tempHome();
    const { run, calls } = recorder();
    const result = await installService(ctx(home, run), "systemd");
    expect(calls).toEqual([
      "systemctl --user daemon-reload",
      "systemctl --user enable --now flaio-daemon.service",
      "systemctl --user restart flaio-daemon.service",
    ]);
    expect(result.warnings).toEqual([]);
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
