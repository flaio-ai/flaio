import { createStore } from "zustand/vanilla";
import { runSafeGit } from "../relay/safe-git.js";
import type { InvestigationCodeRef } from "../contracts/investigation.js";
import { redactSecrets } from "./redact.js";

const LIMITS = { matches: 50, hits: 500, lines: 300, lineChars: 400, fileBytes: 1024 * 1024 };
const DENIED_SEGMENT = /^(\.env.*|.*\.env|.*\.(pem|key|p12|pfx|jks|keystore)|id_(rsa|dsa|ecdsa|ed25519).*|\.npmrc|\.netrc|\.pypirc|\.git-credentials|credentials.*|.*secret.*|.*service[-_]?account.*\.json|.*\.tfstate.*|\.flaio|\.claude|\.ssh|\.aws)$/i;
const REMOTE = /github\.com[:/]+([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/;

type ReadRanges = Readonly<Record<string, readonly (readonly [number, number])[]>>;

export const isDeniedPath = (path: string): boolean => path.split("/").some((part) => DENIED_SEGMENT.test(part));

export interface CodeSnapshot extends InvestigationCodeRef {
  search: (query: string) => Promise<string>;
  read: (path: string, fromLine: number, toLine: number) => Promise<string>;
  wasRead: (path: string, line: number) => boolean;
}

export interface Repository {
  root: string;
  repoFullName: string;
  commitSha: string;
}

const git = (cwd: string, args: string[]): Promise<string> => runSafeGit(cwd, args).then((result) => result.stdout);

export async function repositoryAt(cwd: string): Promise<Repository | null> {
  const read = (args: string[]) => git(cwd, args).then((out) => out.trim(), () => "");
  const [root, commitSha, remote] = await Promise.all([
    read(["rev-parse", "--show-toplevel"]),
    read(["rev-parse", "HEAD"]),
    read(["config", "--get", "remote.origin.url"]),
  ]);
  const match = REMOTE.exec(remote);
  return root && commitSha && match ? { root, commitSha, repoFullName: `${match[1]}/${match[2]}` } : null;
}

async function trackedFiles({ root, commitSha }: Repository): Promise<ReadonlyMap<string, string>> {
  const listing = await git(root, ["ls-tree", "-r", "--full-tree", "-z", commitSha]);
  return new Map(
    listing.split("\0").flatMap((entry) => {
      const match = /^100(?:644|755) blob ([a-f0-9]+)\t([\s\S]+)$/.exec(entry);
      return match && !isDeniedPath(match[2]!) ? [[match[2]!, match[1]!] as const] : [];
    }),
  );
}

const numbered = (lines: readonly string[], first: number): string =>
  lines.map((line, index) => `${first + index}: ${line.slice(0, LIMITS.lineChars)}`).join("\n");

export async function openSnapshot(repository: Repository): Promise<CodeSnapshot> {
  const files = await trackedFiles(repository);
  const seen = createStore<ReadRanges>(() => ({}));
  const redactedLines = async (path: string): Promise<string[]> => {
    const oid = files.get(path);
    if (!oid) throw new Error("That file isn't readable in this investigation");
    const size = Number(await git(repository.root, ["cat-file", "-s", oid]));
    if (size > LIMITS.fileBytes) throw new Error("That file is too large to read");
    const content = await git(repository.root, ["cat-file", "blob", oid]);
    if (content.includes("\0")) throw new Error("That file is binary");
    return redactSecrets(content).split("\n");
  };
  const search = async (query: string): Promise<string> => {
    const args = ["grep", "-n", "-I", "-z", "--no-textconv", "--no-color", "-F", "-e", query, repository.commitSha];
    const out = await git(repository.root, args).catch((error: { code?: unknown }) => {
      if (error.code === 1) return "";
      throw new Error("The search failed");
    });
    const hits = out
      .split("\n")
      .flatMap((row) => {
        const [location = "", line] = row.split("\0");
        const path = location.slice(repository.commitSha.length + 1);
        return files.has(path) ? [{ path, line: Number(line) }] : [];
      })
      .slice(0, LIMITS.hits);
    const paths = [...new Set(hits.map((hit) => hit.path))];
    const readable = await Promise.all(
      paths.map((path) => redactedLines(path).then((lines) => [path, lines] as const, () => [path, []] as const)),
    );
    const linesOf = new Map<string, readonly string[]>(readable);
    const matches = hits.flatMap(({ path, line }) => {
      const text = linesOf.get(path)?.[line - 1];
      return text?.includes(query) ? [`${path}:${line}: ${text.slice(0, LIMITS.lineChars)}`] : [];
    });
    return matches.slice(0, LIMITS.matches).join("\n") || "No matches.";
  };
  const read = async (path: string, fromLine: number, toLine: number): Promise<string> => {
    const lines = await redactedLines(path);
    const last = Math.min(toLine, lines.length, fromLine + LIMITS.lines - 1);
    seen.setState((ranges) => ({ [path]: [...(ranges[path] ?? []), [fromLine, last]] }));
    return numbered(lines.slice(fromLine - 1, last), fromLine) || "That range is past the end of the file.";
  };
  return {
    repoFullName: repository.repoFullName,
    commitSha: repository.commitSha,
    search,
    read,
    wasRead: (path, line) => (seen.getState()[path] ?? []).some(([from, to]) => line >= from && line <= to),
  };
}
