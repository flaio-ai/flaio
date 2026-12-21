export interface ProcessRow {
  pid: number;
  ppid: number | null;
  executable: string;
  command: string;
}

export interface AgentProcessMatcher {
  readonly command: string;
  processMatchPattern(): RegExp;
}

export interface AdoptableProcess<D extends AgentProcessMatcher> {
  row: ProcessRow;
  driver: D;
}

const SCRIPT_INTERPRETERS = new Set(["node", "bun", "deno"]);
const FLAIO_EXECUTABLE = "flaio";
const CLAUDE_DESKTOP_BUNDLE = "/Claude.app/Contents/";
const PID_COLUMN = /^\s*(\d+)\s+(.*)$/;
const PID_PPID_COLUMNS = /^\s*(\d+)\s+(\d+)?\s*(.*)$/;

const toPositiveInt = (value: string | undefined): number | null => {
  const parsed = value ? Number.parseInt(value, 10) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
};

export const parseCommandTable = (output: string): ReadonlyMap<number, string> =>
  new Map(
    output.split("\n").flatMap((line) => {
      const match = PID_COLUMN.exec(line);
      const pid = toPositiveInt(match?.[1]);
      return match && pid ? [[pid, match[2]?.trim() ?? ""] as const] : [];
    }),
  );

export const parseExecutableTable = (
  output: string,
): ReadonlyMap<number, { ppid: number | null; executable: string }> =>
  new Map(
    output.split("\n").flatMap((line) => {
      const match = PID_PPID_COLUMNS.exec(line);
      const pid = toPositiveInt(match?.[1]);
      const executable = match?.[3]?.trim() ?? "";
      return match && pid && executable
        ? [[pid, { ppid: toPositiveInt(match[2]), executable }] as const]
        : [];
    }),
  );

export const parseProcessTable = (executableOutput: string, commandOutput: string): ProcessRow[] => {
  const commands = parseCommandTable(commandOutput);
  return [...parseExecutableTable(executableOutput)].map(([pid, { ppid, executable }]) => ({
    pid,
    ppid,
    executable,
    command: commands.get(pid) ?? executable,
  }));
};

export const executableName = (path: string): string => path.trim().split("/").at(-1) ?? "";

const withoutExtension = (name: string): string => name.replace(/\.[cm]?js$/, "");

const scriptName = (row: ProcessRow): string | null => {
  const [, ...args] = row.command.split(/\s+/);
  const script = args.find((arg) => !arg.startsWith("-"));
  return script ? withoutExtension(executableName(script)) : null;
};

const programName = (row: ProcessRow): string | null => {
  const name = executableName(row.executable);
  return SCRIPT_INTERPRETERS.has(name) ? scriptName(row) : name;
};

export const matchesAgentExecutable = (row: ProcessRow, driver: AgentProcessMatcher): boolean =>
  programName(row) === driver.command && driver.processMatchPattern().test(row.command);

const isFlaioProcess = (row: ProcessRow, selfPid: number): boolean =>
  row.pid === selfPid || executableName(row.executable) === FLAIO_EXECUTABLE;

const isClaudeDesktopProcess = (row: ProcessRow): boolean => row.executable.includes(CLAUDE_DESKTOP_BUNDLE);

export const ancestorsOf = (pid: number, byPid: ReadonlyMap<number, ProcessRow>): ProcessRow[] => {
  const climb = (current: number | null, seen: ReadonlySet<number>): ProcessRow[] => {
    const parent = current === null ? undefined : byPid.get(current);
    return !parent || seen.has(parent.pid)
      ? []
      : [parent, ...climb(parent.ppid, new Set([...seen, parent.pid]))];
  };
  return climb(byPid.get(pid)?.ppid ?? null, new Set([pid]));
};

const matchingDriver = <D extends AgentProcessMatcher>(row: ProcessRow, drivers: readonly D[]): D | undefined =>
  drivers.find((driver) => matchesAgentExecutable(row, driver));

export const adoptableAgents = <D extends AgentProcessMatcher>(
  rows: readonly ProcessRow[],
  drivers: readonly D[],
  selfPid: number,
): AdoptableProcess<D>[] => {
  const byPid = new Map(rows.map((row) => [row.pid, row] as const));
  const isManager = (row: ProcessRow): boolean =>
    isFlaioProcess(row, selfPid) || isClaudeDesktopProcess(row) || matchingDriver(row, drivers) !== undefined;
  const isManaged = (row: ProcessRow): boolean => row.pid === selfPid || ancestorsOf(row.pid, byPid).some(isManager);

  return rows.flatMap((row) => {
    const driver = matchingDriver(row, drivers);
    return driver && !isManaged(row) ? [{ row, driver }] : [];
  });
};
