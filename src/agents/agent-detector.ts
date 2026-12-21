import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { getAllDrivers } from "./agent-registry.js";
import type { BaseDriver } from "./drivers/base-driver.js";
import { adoptableAgents, parseProcessTable, type AdoptableProcess, type ProcessRow } from "./process-tree.js";

export interface DetectedAgent {
  pid: number;
  driverName: string;
  displayName: string;
  command: string;
  cwd: string | null;
}

const PS_TIMEOUT_MS = 5000;
const LSOF_TIMEOUT_MS = 3000;

function execAsync(cmd: string, args: string[], timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: "utf-8", timeout: timeoutMs }, (err, stdout) => {
      resolve(err ? null : stdout);
    });
  });
}

const readProcessTable = (): Promise<ProcessRow[] | null> =>
  Promise.all([
    execAsync("ps", ["-axo", "pid=,ppid=,comm="], PS_TIMEOUT_MS),
    execAsync("ps", ["-axo", "pid=,command="], PS_TIMEOUT_MS),
  ]).then(([executables, commands]) =>
    executables && commands ? parseProcessTable(executables, commands) : null,
  );

export const cwdFromLsof = (output: string): string | null => {
  const lines = output.split("\n");
  const cwdIndex = lines.indexOf("fcwd");
  const next = cwdIndex >= 0 ? lines[cwdIndex + 1] : undefined;
  return next?.startsWith("n") ? next.slice(1) : null;
};

const readCwd = (pid: number): Promise<string | null> =>
  execAsync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], LSOF_TIMEOUT_MS).then((output) =>
    output ? cwdFromLsof(output) : null,
  );

const toDetectedAgent = ({ row, driver }: AdoptableProcess<BaseDriver>, cwd: string | null): DetectedAgent => ({
  pid: row.pid,
  driverName: driver.name,
  displayName: driver.displayName,
  command: driver.command,
  cwd,
});

const describeAgents = (found: readonly AdoptableProcess<BaseDriver>[]): Promise<DetectedAgent[]> =>
  Promise.all(found.map((agent) => readCwd(agent.row.pid).then((cwd) => toDetectedAgent(agent, cwd))));

export const sameAgents = (a: readonly DetectedAgent[], b: readonly DetectedAgent[]): boolean =>
  a.length === b.length && a.every((agent, i) => agent.pid === b[i]?.pid && agent.driverName === b[i]?.driverName);

export class AgentDetector extends EventEmitter {
  private timer: ReturnType<typeof setInterval> | null = null;
  private _detected: DetectedAgent[] = [];
  private ignoredPids: ReadonlySet<number> = new Set();
  private scanning = false;

  get detected(): DetectedAgent[] {
    return this._detected;
  }

  ignorePid(pid: number): void {
    this.ignoredPids = new Set([...this.ignoredPids, pid]);
  }

  start(intervalMs: number = 5000): void {
    void this.scan();
    this.timer = setInterval(() => void this.scan(), intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private scan(): Promise<void> {
    if (this.scanning) return Promise.resolve();
    this.scanning = true;
    return readProcessTable()
      .then((rows) => (rows ? this.detectFrom(rows) : undefined))
      .catch(() => undefined)
      .finally(() => {
        this.scanning = false;
      });
  }

  private detectFrom(rows: readonly ProcessRow[]): Promise<void> {
    const livePids = new Set(rows.map((row) => row.pid));
    this.ignoredPids = new Set([...this.ignoredPids].filter((pid) => livePids.has(pid)));
    const found = adoptableAgents(rows, getAllDrivers(), process.pid).filter(
      ({ row }) => !this.ignoredPids.has(row.pid),
    );
    return describeAgents(found).then((detected) => this.publish(detected));
  }

  private publish(detected: DetectedAgent[]): void {
    if (sameAgents(detected, this._detected)) return;
    this._detected = detected;
    this.emit("change", detected);
  }
}
