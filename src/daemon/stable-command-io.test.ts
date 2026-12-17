import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { currentCommandInputs, diskProbe } from "./stable-command-io.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("diskProbe", () => {
  it.skipIf(process.platform === "win32")("resolves a bin link to the script and tells executable files apart", () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flaio-probe-")));
    dirs.push(dir);
    const script = path.join(dir, "cli.js");
    fs.writeFileSync(script, "#!/usr/bin/env node\n", { mode: 0o755 });
    fs.symlinkSync(script, path.join(dir, "flaio"));
    fs.writeFileSync(path.join(dir, "data.txt"), "x", { mode: 0o644 });
    expect(diskProbe.realpath(path.join(dir, "flaio"))).toBe(script);
    expect(diskProbe.realpath(path.join(dir, "missing"))).toBeNull();
    expect(diskProbe.isExecutableFile(path.join(dir, "flaio"))).toBe(true);
    expect(diskProbe.isExecutableFile(path.join(dir, "data.txt"))).toBe(false);
    expect(diskProbe.isExecutableFile(dir)).toBe(false);
  });
});

describe("currentCommandInputs", () => {
  it("lists the temp folders with links resolved", () => {
    const tmp = currentCommandInputs({ PATH: "/usr/bin" }).tmpDirs;
    expect(tmp).toContain(os.tmpdir());
    expect(tmp).toContain(fs.realpathSync(os.tmpdir()));
  });
});
