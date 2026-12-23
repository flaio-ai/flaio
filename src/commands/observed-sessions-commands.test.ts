import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const setup = vi.hoisted(() => ({
  runGlobalSetup: vi.fn(),
  runGlobalUninstall: vi.fn(),
  defaultSetupDeps: vi.fn(() => ({ deps: true })),
}));
const analytics = vi.hoisted(() => ({ trackCliEvent: vi.fn(), shutdownAnalytics: vi.fn(() => Promise.resolve()) }));
const daemon = vi.hoisted(() => ({ runDaemon: vi.fn(() => Promise.resolve(3)) }));

vi.mock("../daemon/setup-command.js", () => setup);
vi.mock("../analytics/index.js", () => analytics);
vi.mock("../daemon/daemon.js", () => daemon);

import { runDaemonCommand, runSetupCommand, setupCommandName } from "./observed-sessions-commands.js";

class Exit extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

let stderr: string[] = [];

beforeEach(() => {
  stderr = [];
  vi.spyOn(process, "exit").mockImplementation((code?: string | number | null) => {
    throw new Exit(Number(code));
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  setup.runGlobalSetup.mockReset();
  setup.runGlobalUninstall.mockReset();
  setup.defaultSetupDeps.mockReset().mockImplementation(() => ({ deps: true }));
});

const opts = { service: true, mcp: true };

describe("runSetupCommand", () => {
  it("installs with --global and exits 0", async () => {
    setup.runGlobalSetup.mockResolvedValue({});
    // The real process.exit never returns; record it here so the success path is not mistaken for a failure.
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    await runSetupCommand({ ...opts, global: true, yes: true });
    expect(exit.mock.calls).toEqual([[0]]);
    expect(stderr).toEqual([]);
    expect(setup.runGlobalSetup).toHaveBeenCalledWith({ yes: true, dryRun: undefined, service: true, mcp: true }, { deps: true });
    expect(analytics.trackCliEvent).toHaveBeenCalledWith("cli_command_executed", { command: "setup --global" });
  });

  it("refuses both or neither of --global and --uninstall with exit 2", async () => {
    await expect(runSetupCommand({ ...opts, global: true, uninstall: true })).rejects.toEqual(new Exit(2));
    await expect(runSetupCommand(opts)).rejects.toEqual(new Exit(2));
    expect(stderr).toEqual(["Use exactly one of --global or --uninstall.\n", "Use exactly one of --global or --uninstall.\n"]);
    expect(setup.runGlobalSetup).not.toHaveBeenCalled();
  });

  it("reports a failed uninstall and exits 1", async () => {
    setup.runGlobalUninstall.mockRejectedValue(new Error("settings are not JSON"));
    await expect(runSetupCommand({ ...opts, uninstall: true })).rejects.toEqual(new Exit(1));
    expect(stderr).toEqual(["flaio setup failed: settings are not JSON\n"]);
  });

  it("reports dependencies that throw while being built", async () => {
    setup.defaultSetupDeps.mockImplementation(() => {
      throw "no tty";
    });
    await expect(runSetupCommand({ ...opts, global: true })).rejects.toEqual(new Exit(1));
    expect(stderr).toEqual(["flaio setup failed: no tty\n"]);
  });
});

describe("runDaemonCommand", () => {
  it("exits with the daemon's code after flushing analytics", async () => {
    await expect(runDaemonCommand("9.9.9")).rejects.toEqual(new Exit(3));
    expect(analytics.shutdownAnalytics).toHaveBeenCalled();
    expect(daemon.runDaemon).toHaveBeenCalledWith("9.9.9");
  });
});

describe("setupCommandName", () => {
  it("names setup and uninstall runs", () => {
    expect(setupCommandName({ uninstall: true })).toBe("setup --uninstall");
    expect(setupCommandName({})).toBe("setup --global");
  });
});
