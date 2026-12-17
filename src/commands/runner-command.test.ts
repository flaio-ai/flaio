import { afterEach, describe, expect, it, vi } from "vitest";

const runner = vi.hoisted(() => ({ runCloudRunnerOnce: vi.fn(() => Promise.resolve(4)) }));
const analytics = vi.hoisted(() => ({ shutdownAnalytics: vi.fn(() => Promise.reject(new Error("offline"))) }));
vi.mock("../runner/command.js", () => runner);
vi.mock("../analytics/index.js", () => analytics);

import { runRunnerCommand } from "./runner-command.js";

class Exit extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

afterEach(() => vi.restoreAllMocks());

const mockExit = () =>
  vi.spyOn(process, "exit").mockImplementation((code?: string | number | null) => {
    throw new Exit(Number(code));
  });

describe("runRunnerCommand", () => {
  it("runs one job and exits with its code even when analytics cannot flush", async () => {
    mockExit();
    await expect(runRunnerCommand({ once: true })).rejects.toEqual(new Exit(4));
    expect(runner.runCloudRunnerOnce).toHaveBeenCalledTimes(1);
  });

  it("refuses to run without --once", async () => {
    mockExit();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await expect(runRunnerCommand({})).rejects.toEqual(new Exit(2));
    expect(stderr).toHaveBeenCalledWith("flaio runner: only --once is supported\n");
  });
});
