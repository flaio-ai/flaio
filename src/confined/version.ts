import { execFile } from "node:child_process";
import type { ConfinedDeps } from "./types.js";

export const MINIMUM_CLAUDE_VERSION = [2, 1, 355] as const;
const SUPPORTED_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set(["darwin", "linux"]);
const VERSION = /^(\d+)\.(\d+)\.(\d+)/;

export function isSupportedVersion(text: string): boolean {
  const parsed = VERSION.exec(text.trim())?.slice(1).map(Number);
  if (!parsed) return false;
  const differing = MINIMUM_CLAUDE_VERSION.findIndex((part, index) => parsed[index] !== part);
  return differing === -1 || parsed[differing]! > MINIMUM_CLAUDE_VERSION[differing]!;
}

const versionOf = ({ command, env }: ConfinedDeps): Promise<string> =>
  new Promise((resolve) => {
    execFile(command, ["--version"], { env, timeout: 15_000 }, (error, stdout) => resolve(error ? "" : String(stdout)));
  });

export async function preflightProblem(deps: ConfinedDeps): Promise<string | null> {
  if (!SUPPORTED_PLATFORMS.has(deps.platform)) return "This needs macOS or Linux.";
  const version = await versionOf(deps);
  if (isSupportedVersion(version)) return null;
  const found = VERSION.exec(version.trim())?.[0];
  const minimum = MINIMUM_CLAUDE_VERSION.join(".");
  return found
    ? `This needs Claude Code ${minimum} or later. Version ${found} is installed.`
    : `This needs Claude Code ${minimum} or later, and it wasn't found.`;
}
