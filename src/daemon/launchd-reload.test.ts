import { describe, expect, it } from "vitest";
import type { CommandResult, RunCommand } from "./global-setup.js";
import { BOOTSTRAP_RETRY_MS, reloadLaunchdAgent, UNLOAD_POLL_MS } from "./launchd-reload.js";

const agent = { domain: "gui/501", label: "ai.flaio.daemon", plistPath: "/h/a.plist" };
const result = (code: number, stderr = ""): CommandResult => ({ code, stdout: "", stderr });

/** launchd with an old agent that needs `stopMs` to go away after bootout. */
function fakeLaunchd(opts: { loaded: boolean; stopMs?: number; bootstrapCodes?: number[] }) {
  let now = 0;
  let goneAt = opts.loaded ? Infinity : 0;
  const codes = [...(opts.bootstrapCodes ?? [])];
  const calls: string[] = [];
  const run: RunCommand = async (_cmd, args) => {
    calls.push(args[0]!);
    const present = now < goneAt;
    if (args[0] === "bootout") {
      if (!present) return result(3, "No such process");
      goneAt = now + (opts.stopMs ?? 0);
      return result(0);
    }
    if (args[0] === "print") return result(present ? 0 : 113);
    if (present) return result(5, "Bootstrap failed: 5: Input/output error");
    return result(codes.shift() ?? 0);
  };
  const wait = async (ms: number) => {
    now += ms;
  };
  return { run, wait, calls, elapsed: () => now };
}

const count = (calls: string[], name: string) => calls.filter((c) => c === name).length;

describe("reloadLaunchdAgent", () => {
  it("waits for a running daemon to finish stopping before loading the new one", async () => {
    const launchd = fakeLaunchd({ loaded: true, stopMs: 3000 });
    expect((await reloadLaunchdAgent(launchd.run, agent, launchd.wait)).code).toBe(0);
    expect(count(launchd.calls, "bootstrap")).toBe(1);
    expect(launchd.elapsed()).toBe(3000);
  });

  it("loads at once when nothing was loaded", async () => {
    const launchd = fakeLaunchd({ loaded: false });
    expect((await reloadLaunchdAgent(launchd.run, agent, launchd.wait)).code).toBe(0);
    expect(launchd.calls).toEqual(["bootout", "print", "bootstrap"]);
    expect(launchd.elapsed()).toBe(0);
  });

  it("tries again while launchd is still busy", async () => {
    const launchd = fakeLaunchd({ loaded: false, bootstrapCodes: [5, 37, 0] });
    expect((await reloadLaunchdAgent(launchd.run, agent, launchd.wait)).code).toBe(0);
    expect(count(launchd.calls, "bootstrap")).toBe(3);
  });

  it("reports another bootstrap error at once", async () => {
    const launchd = fakeLaunchd({ loaded: false, bootstrapCodes: [1] });
    expect((await reloadLaunchdAgent(launchd.run, agent, launchd.wait)).code).toBe(1);
    expect(count(launchd.calls, "bootstrap")).toBe(1);
  });

  it("gives up with launchd's error when the old daemon never goes away", async () => {
    const launchd = fakeLaunchd({ loaded: true, stopMs: Infinity });
    expect((await reloadLaunchdAgent(launchd.run, agent, launchd.wait)).code).toBe(5);
    expect(count(launchd.calls, "bootstrap")).toBe(1 + BOOTSTRAP_RETRY_MS.length);
  });

  it("outlasts launchd's 20 s stop timeout", () => {
    expect(UNLOAD_POLL_MS.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThan(20_000);
  });
});
