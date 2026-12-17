// ---------------------------------------------------------------------------
// Lasting paths for what `flaio setup --global` writes down: the node binary
// for the hooks, and the command that starts flaio for the user MCP server
// and the launchd / systemd service. Those entries outlive the shell that ran
// setup, so every path must be absolute (launchd and systemd do not search
// PATH) and must survive the things that move files around:
//   - a global npm install starts through a bin link (`…/bin/flaio`), not
//     through `dist/cli.js`, so the link is resolved to the real script;
//   - Homebrew's node binary sits in a versioned Cellar folder that
//     `brew upgrade` deletes, so the unversioned `…/bin/node` on PATH is
//     preferred when it is the same binary;
//   - fnm puts per-shell folders on PATH, npx runs from a cache, and the
//     system temp dir is cleared: none of those are written down.
// Pure: the file system is reached through a PathProbe.
// ---------------------------------------------------------------------------

import path from "node:path";
import type { FlaioCommand } from "./global-setup-io.js";

export interface PathProbe {
  /** The real path (links resolved), or null when it does not exist. */
  realpath(p: string): string | null;
  /** An existing regular file this user may run. */
  isExecutableFile(p: string): boolean;
}

export interface CommandInputs {
  /** `process.argv[1]`: the script node was started with. */
  argv1: string | undefined;
  /** `process.execPath`: the node binary running now. */
  execPath: string;
  pathEnv: string;
  /** Temp folders (as given and with links resolved). */
  tmpDirs: readonly string[];
  platform: NodeJS.Platform;
  cwd: string;
}

export type FlaioCommandResult = { ok: true; flaio: FlaioCommand } | { ok: false; reason: string };

const BUILT_SCRIPT = /\.(c|m)?js$/;
// fnm per-shell folders, the npx cache, pnpm dlx's cache.
const SHORT_LIVED_FOLDERS = [/[\\/]fnm_multishells[\\/]/, /[\\/]_npx[\\/]/, /[\\/]pnpm[\\/]dlx[\\/]/];

function isInside(dir: string, p: string): boolean {
  const rel = path.relative(dir, p);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** A path that may be gone tomorrow: a per-shell, cache or temp folder. */
export function isShortLived(p: string, tmpDirs: readonly string[]): boolean {
  return SHORT_LIVED_FOLDERS.some((re) => re.test(p)) || tmpDirs.some((dir) => dir !== "" && isInside(dir, p));
}

/** Candidate files for a command name in PATH order (with Windows extensions). */
export function pathCandidates(name: string, pathEnv: string, platform: NodeJS.Platform): string[] {
  const delimiter = platform === "win32" ? ";" : ":";
  const names = platform === "win32" ? [`${name}.exe`, `${name}.cmd`, name] : [name];
  return pathEnv
    .split(delimiter)
    .filter((dir) => dir !== "" && path.isAbsolute(dir))
    .flatMap((dir) => names.map((n) => path.join(dir, n)));
}

/**
 * The node binary to write down: the first lasting PATH entry that is the
 * very binary running now (Homebrew's unversioned link), else that binary.
 */
export function stableNodePath(inputs: CommandInputs, probe: PathProbe): string {
  const running = probe.realpath(inputs.execPath) ?? inputs.execPath;
  const onPath = pathCandidates("node", inputs.pathEnv, inputs.platform).find(
    (candidate) =>
      !isShortLived(candidate, inputs.tmpDirs) && probe.isExecutableFile(candidate) && probe.realpath(candidate) === running,
  );
  return onPath ?? inputs.execPath;
}

/** The built CLI script behind a path (a bin link or the script), if it lasts. */
function lastingScript(p: string, inputs: CommandInputs, probe: PathProbe): string | null {
  const real = probe.realpath(path.resolve(inputs.cwd, p));
  return real && BUILT_SCRIPT.test(real) && !isShortLived(real, inputs.tmpDirs) ? real : null;
}

/** The installed `flaio` found on PATH, as its built script. */
function scriptOnPath(inputs: CommandInputs, probe: PathProbe): string | null {
  return (
    pathCandidates("flaio", inputs.pathEnv, inputs.platform)
      .filter((candidate) => !isShortLived(candidate, inputs.tmpDirs) && probe.isExecutableFile(candidate))
      .map((candidate) => lastingScript(candidate, inputs, probe))
      .find((script): script is string => script !== null) ?? null
  );
}

/**
 * How to start this flaio from a hook, MCP config or service: the lasting
 * node binary running the real CLI script. Running from source (tsx) or from
 * a short-lived folder (npx) falls back to an installed `flaio` on PATH; with
 * none, there is nothing lasting to write down.
 */
export function resolveFlaioCommand(inputs: CommandInputs, probe: PathProbe, nodePath: string): FlaioCommandResult {
  const script = (inputs.argv1 ? lastingScript(inputs.argv1, inputs, probe) : null) ?? scriptOnPath(inputs, probe);
  if (script) return { ok: true, flaio: { command: nodePath, args: [script] } };
  return {
    ok: false,
    reason:
      "flaio is not installed in a lasting place (it runs from source, npx or a temp folder). Install it with `npm install -g flaio-cli` and run `flaio setup --global` again.",
  };
}

/** The service's PATH: node's folder first, without short-lived folders. */
export function servicePathEnv(pathEnv: string, nodePath: string, inputs: Pick<CommandInputs, "tmpDirs" | "platform">): string {
  const delimiter = inputs.platform === "win32" ? ";" : ":";
  const dirs = [path.dirname(nodePath), ...pathEnv.split(delimiter)].filter(
    (dir) => dir !== "" && path.isAbsolute(dir) && !isShortLived(path.join(dir, "x"), inputs.tmpDirs),
  );
  return [...new Set(dirs)].join(delimiter) || "/usr/bin:/bin";
}
