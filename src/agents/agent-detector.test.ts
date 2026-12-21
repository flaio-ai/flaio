import { afterEach, describe, expect, it, vi } from "vitest";
import { PS_COMMANDS, PS_EXECUTABLES } from "./__fixtures__/ps-host-tree.js";

type ExecCallback = (err: Error | null, stdout: string) => void;
type Responder = (cmd: string, args: readonly string[]) => string | Error;

const responder = vi.hoisted(() => ({ current: null as Responder | null }));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: (cmd: string, args: readonly string[], _opts: unknown, cb: ExecCallback) => {
    const result = responder.current ? responder.current(cmd, args) : new Error("no responder");
    if (result instanceof Error) cb(result, "");
    else cb(null, result);
  },
}));

const { AgentDetector } = await import("./agent-detector.js");

const hostTable: Responder = (cmd, args) => {
  if (cmd === "ps") return args.join(" ").includes("comm=") ? PS_EXECUTABLES : PS_COMMANDS;
  return `p${args[2]}\nfcwd\nn/work/${args[2]}\n`;
};

const scanOnce = (detector: InstanceType<typeof AgentDetector>): Promise<void> =>
  (detector as unknown as { scan: () => Promise<void> }).scan();

afterEach(() => {
  responder.current = null;
});

describe("AgentDetector", () => {
  it("reports only top-level agents with their cwd", async () => {
    responder.current = hostTable;
    const detector = new AgentDetector();
    await scanOnce(detector);
    expect(detector.detected.map((a) => [a.pid, a.cwd])).toEqual([
      [62620, "/work/62620"],
      [49748, "/work/49748"],
      [5000, "/work/5000"],
      [5300, "/work/5300"],
      [6000, "/work/6000"],
    ]);
  });

  it("keeps the previous list when ps fails", async () => {
    responder.current = hostTable;
    const detector = new AgentDetector();
    await scanOnce(detector);
    const before = detector.detected;
    const onChange = vi.fn();
    detector.on("change", onChange);

    responder.current = (cmd, args) => (cmd === "ps" ? new Error("ps failed") : hostTable(cmd, args));
    await scanOnce(detector);

    expect(detector.detected).toBe(before);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("leaves cwd null when lsof fails", async () => {
    responder.current = (cmd, args) => (cmd === "lsof" ? new Error("lsof failed") : hostTable(cmd, args));
    const detector = new AgentDetector();
    await scanOnce(detector);
    expect(detector.detected.every((a) => a.cwd === null)).toBe(true);
    expect(detector.detected).toHaveLength(5);
  });

  it("skips ignored pids", async () => {
    responder.current = hostTable;
    const detector = new AgentDetector();
    detector.ignorePid(62620);
    await scanOnce(detector);
    expect(detector.detected.map((a) => a.pid)).not.toContain(62620);
  });
});
