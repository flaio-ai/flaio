import type { AgentIo } from "../../contracts/agent-activity.js";

const WRITE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const READ_TOOLS = new Set(["Read", "Glob", "Grep", "LS", "NotebookRead"]);
const WRITING_COMMANDS = new Set(["tee", "mv", "cp", "rm", "mkdir", "touch", "patch"]);
const WRITING_GIT_SUBCOMMANDS = new Set(["apply", "checkout", "restore", "commit"]);
const COMMAND_PREFIXES = new Set(["sudo", "env", "command", "exec", "time", "nohup"]);
const GIT_OPTIONS_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);

const QUOTED_TEXT = /'[^']*'|"(?:[^"\\]|\\.)*"/g;
const SEGMENT_SEPARATOR = /&&|\|\||[;|\n]/;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const FILE_REDIRECT = /(?:^|[^0-9&<>-])>>?\s*(?!&|\/dev\/null\b)[^\s>&]/;

const withoutQuotedText = (command: string): string => command.replace(QUOTED_TEXT, "''");

const commandWords = (segment: string): string[] => {
  const words = segment.trim().split(/\s+/).filter(Boolean);
  const start = words.findIndex((word) => !ENV_ASSIGNMENT.test(word) && !COMMAND_PREFIXES.has(word));
  return start < 0 ? [] : words.slice(start);
};

const programOf = (words: readonly string[]): string => words[0]?.split("/").at(-1) ?? "";

const gitSubcommand = (args: readonly string[]): string | null => {
  const skipNext = (i: number): boolean => i > 0 && GIT_OPTIONS_WITH_VALUE.has(args[i - 1] ?? "");
  return args.find((arg, i) => !arg.startsWith("-") && !skipNext(i)) ?? null;
};

const isInPlaceSed = (args: readonly string[]): boolean =>
  args.some((arg) => arg === "--in-place" || arg.startsWith("--in-place=") || /^-[a-zA-Z]*i/.test(arg));

const isWritingSegment = (segment: string): boolean => {
  const words = commandWords(segment);
  const program = programOf(words);
  const args = words.slice(1);
  if (WRITING_COMMANDS.has(program)) return true;
  if (program === "sed") return isInPlaceSed(args);
  if (program === "git") return WRITING_GIT_SUBCOMMANDS.has(gitSubcommand(args) ?? "");
  return false;
};

export const isWritingBashCommand = (command: string): boolean => {
  const unquoted = withoutQuotedText(command);
  return FILE_REDIRECT.test(unquoted) || unquoted.split(SEGMENT_SEPARATOR).some(isWritingSegment);
};

const bashCommandOf = (input: Readonly<Record<string, unknown>>): string | null =>
  typeof input.command === "string" ? input.command : null;

export const classifyToolIo = (tool: string, input: Readonly<Record<string, unknown>>): AgentIo | null => {
  if (WRITE_TOOLS.has(tool)) return "write";
  if (READ_TOOLS.has(tool)) return "read";
  if (tool !== "Bash") return null;
  const command = bashCommandOf(input);
  if (command === null) return null;
  return isWritingBashCommand(command) ? "write" : "read";
};
