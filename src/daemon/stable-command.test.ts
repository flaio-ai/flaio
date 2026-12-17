import { describe, expect, it } from "vitest";
import {
  isShortLived,
  pathCandidates,
  resolveFlaioCommand,
  servicePathEnv,
  stableNodePath,
  type CommandInputs,
  type PathProbe,
} from "./stable-command.js";

/** A fake disk: links (path → real path) and the executable files. */
function disk(links: Record<string, string>, executables: string[]): PathProbe {
  const real = (p: string): string | null => links[p] ?? (executables.includes(p) || Object.values(links).includes(p) ? p : null);
  return { realpath: real, isExecutableFile: (p) => executables.includes(p) || (p in links && executables.includes(links[p])) };
}

const TMP = ["/tmp", "/private/tmp", "/var/folders/xy/T"];

function inputs(overrides: Partial<CommandInputs>): CommandInputs {
  return { argv1: undefined, execPath: "/usr/bin/node", pathEnv: "/usr/bin:/bin", tmpDirs: TMP, platform: "darwin", cwd: "/home/u", ...overrides };
}

function resolve(i: CommandInputs, probe: PathProbe) {
  return resolveFlaioCommand(i, probe, stableNodePath(i, probe));
}

describe("resolveFlaioCommand + stableNodePath: install layouts", () => {
  it("nvm global install: started through the bin link, written as node + the real script", () => {
    const bin = "/home/u/.nvm/versions/node/v24.13.0/bin";
    const script = "/home/u/.nvm/versions/node/v24.13.0/lib/node_modules/flaio-cli/dist/cli.js";
    const probe = disk({ [`${bin}/flaio`]: script }, [`${bin}/node`, script]);
    const i = inputs({ argv1: `${bin}/flaio`, execPath: `${bin}/node`, pathEnv: `${bin}:/usr/bin:/bin` });
    expect(resolve(i, probe)).toEqual({ ok: true, flaio: { command: `${bin}/node`, args: [script] } });
  });

  it("Homebrew: the unversioned /opt/homebrew/bin/node, not the Cellar folder brew upgrade deletes", () => {
    const cellarNode = "/opt/homebrew/Cellar/node/25.2.1/bin/node";
    const script = "/opt/homebrew/lib/node_modules/flaio-cli/dist/cli.js";
    const probe = disk({ "/opt/homebrew/bin/node": cellarNode, "/opt/homebrew/bin/flaio": script }, [cellarNode, script]);
    const i = inputs({ argv1: "/opt/homebrew/bin/flaio", execPath: cellarNode, pathEnv: "/opt/homebrew/bin:/usr/bin:/bin" });
    expect(resolve(i, probe)).toEqual({ ok: true, flaio: { command: "/opt/homebrew/bin/node", args: [script] } });
  });

  it("fnm: skips the per-shell multishell folder and keeps the installed node", () => {
    const installed = "/home/u/.local/share/fnm/node-versions/v24.13.0/installation/bin/node";
    const shell = "/home/u/.local/state/fnm_multishells/123_456/bin";
    const script = "/home/u/.local/share/fnm/node-versions/v24.13.0/installation/lib/node_modules/flaio-cli/dist/cli.js";
    const probe = disk({ [`${shell}/node`]: installed, [`${shell}/flaio`]: script }, [installed, script]);
    const i = inputs({ argv1: `${shell}/flaio`, execPath: installed, pathEnv: `${shell}:/usr/bin:/bin` });
    expect(resolve(i, probe)).toEqual({ ok: true, flaio: { command: installed, args: [script] } });
  });

  it("Volta and asdf: a shim `node` on PATH is a different file, so the running node is written down", () => {
    const real = "/home/u/.volta/tools/image/node/24.13.0/bin/node";
    const script = "/home/u/.volta/tools/image/packages/flaio-cli/lib/node_modules/flaio-cli/dist/cli.js";
    const probe = disk({}, ["/home/u/.volta/bin/node", real, script]);
    const i = inputs({ argv1: script, execPath: real, pathEnv: "/home/u/.volta/bin:/usr/bin" });
    expect(resolve(i, probe)).toEqual({ ok: true, flaio: { command: real, args: [script] } });
  });

  it("pnpm / yarn / a git checkout: node started with the script itself", () => {
    const script = "/home/u/code/flaio/dist/cli.js";
    const probe = disk({}, ["/usr/bin/node", script]);
    expect(resolve(inputs({ argv1: "dist/cli.js", cwd: "/home/u/code/flaio" }), probe)).toEqual({
      ok: true,
      flaio: { command: "/usr/bin/node", args: [script] },
    });
  });

  it("npx: the cache copy is not written down; an installed flaio on PATH is used instead", () => {
    const cached = "/home/u/.npm/_npx/9f1/node_modules/flaio-cli/dist/cli.js";
    const installed = "/usr/local/lib/node_modules/flaio-cli/dist/cli.js";
    const probe = disk({ "/home/u/.npm/_npx/9f1/node_modules/.bin/flaio": cached, "/usr/local/bin/flaio": installed }, [
      "/usr/bin/node",
      cached,
      installed,
    ]);
    const i = inputs({ argv1: "/home/u/.npm/_npx/9f1/node_modules/.bin/flaio", pathEnv: "/usr/local/bin:/usr/bin" });
    expect(resolve(i, probe)).toEqual({ ok: true, flaio: { command: "/usr/bin/node", args: [installed] } });
  });

  it("npx with nothing installed: refuses, with how to fix it", () => {
    const cached = "/home/u/.npm/_npx/9f1/node_modules/flaio-cli/dist/cli.js";
    const probe = disk({ "/home/u/.npm/_npx/9f1/node_modules/.bin/flaio": cached }, ["/usr/bin/node", cached]);
    const result = resolve(inputs({ argv1: "/home/u/.npm/_npx/9f1/node_modules/.bin/flaio" }), probe);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toContain("npm install -g flaio-cli");
  });

  it("a copy in the system temp folder is not written down", () => {
    const probe = disk({}, ["/usr/bin/node", "/private/tmp/flaio/dist/cli.js"]);
    expect(resolve(inputs({ argv1: "/private/tmp/flaio/dist/cli.js" }), probe).ok).toBe(false);
  });

  it("running from source (tsx src/cli.tsx) uses the installed flaio on PATH", () => {
    const installed = "/usr/local/lib/node_modules/flaio-cli/dist/cli.js";
    const probe = disk({ "/usr/local/bin/flaio": installed }, ["/usr/bin/node", "/home/u/code/flaio/src/cli.tsx", installed]);
    const i = inputs({ argv1: "src/cli.tsx", cwd: "/home/u/code/flaio", pathEnv: "/usr/local/bin:/usr/bin" });
    expect(resolve(i, probe)).toEqual({ ok: true, flaio: { command: "/usr/bin/node", args: [installed] } });
  });

  it("never writes the bare name `flaio` (launchd and systemd do not search PATH)", () => {
    const probe = disk({}, ["/usr/bin/node"]);
    const result = resolve(inputs({ argv1: "/home/u/code/flaio/src/cli.tsx" }), probe);
    expect(result.ok).toBe(false);
  });
});

describe("path helpers", () => {
  it("short-lived: temp folders, fnm shells, npx and pnpm dlx caches", () => {
    expect(isShortLived("/private/tmp/a/cli.js", TMP)).toBe(true);
    expect(isShortLived("/var/folders/xy/T/a", TMP)).toBe(true);
    expect(isShortLived("/home/u/.local/state/fnm_multishells/1_2/bin/node", TMP)).toBe(true);
    expect(isShortLived("/home/u/.npm/_npx/1/node_modules/x.js", TMP)).toBe(true);
    expect(isShortLived("/home/u/Library/Caches/pnpm/dlx/abc/node_modules/x.js", TMP)).toBe(true);
    expect(isShortLived("/tmpfiles/x", TMP)).toBe(false);
    expect(isShortLived("/opt/homebrew/bin/node", TMP)).toBe(false);
  });

  it("PATH candidates in order, with .exe and .cmd on Windows", () => {
    expect(pathCandidates("node", "/a:/b::relative", "linux")).toEqual(["/a/node", "/b/node"]);
    expect(pathCandidates("node", "/a;/b", "win32")).toEqual(["/a/node.exe", "/a/node.cmd", "/a/node", "/b/node.exe", "/b/node.cmd", "/b/node"]);
  });

  it("service PATH: node's folder first, no duplicates, no short-lived folders", () => {
    const pathEnv = "/home/u/.local/state/fnm_multishells/1_2/bin:/opt/homebrew/bin:/usr/bin:/private/tmp/x:/opt/homebrew/bin";
    expect(servicePathEnv(pathEnv, "/opt/homebrew/bin/node", { tmpDirs: TMP, platform: "darwin" })).toBe("/opt/homebrew/bin:/usr/bin");
  });
});
