import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { copyToClipboard, osc52 } from "./clipboard.js";

const ENV_KEYS = ["PATH", "SSH_CONNECTION", "SSH_TTY", "WAYLAND_DISPLAY", "DISPLAY"] as const;

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
}

describe.skipIf(process.platform === "win32")("copyToClipboard", () => {
  let dir: string;
  let saved: Record<string, string | undefined>;
  let out: string;

  /** Put stand-ins for every clipboard tool first on PATH; they save stdin to a file. */
  function installTools(exitCode: number): void {
    for (const name of ["pbcopy", "wl-copy", "xclip"]) {
      const file = path.join(dir, name);
      fs.writeFileSync(file, `#!/bin/sh\ncat > "${out}"\nexit ${exitCode}\n`);
      fs.chmodSync(file, 0o755);
    }
    process.env.PATH = `${dir}${path.delimiter}${saved.PATH ?? ""}`;
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-clip-"));
    out = path.join(dir, "copied.txt");
    saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    delete process.env.SSH_CONNECTION;
    delete process.env.SSH_TTY;
    delete process.env.DISPLAY;
    process.env.WAYLAND_DISPLAY = "test";
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("hands the text to the platform's clipboard tool", async () => {
    installTools(0);
    const terminal: string[] = [];
    copyToClipboard("héllo\nwörld ✓", (data) => terminal.push(data));
    await waitFor(() => fs.existsSync(out) && fs.readFileSync(out, "utf8") !== "");
    expect(fs.readFileSync(out, "utf8")).toBe("héllo\nwörld ✓");
    await new Promise((r) => setTimeout(r, 50));
    expect(terminal).toEqual([]);
  });

  it("falls back to the terminal when the tool fails", async () => {
    installTools(1);
    const terminal: string[] = [];
    copyToClipboard("text", (data) => terminal.push(data));
    await waitFor(() => terminal.length > 0);
    expect(terminal).toEqual([osc52("text")]);
  });

  it("falls back to the terminal when there is no tool", async () => {
    process.env.PATH = dir; // empty directory: nothing to run
    const terminal: string[] = [];
    copyToClipboard("text", (data) => terminal.push(data));
    await waitFor(() => terminal.length > 0);
    expect(terminal).toEqual([osc52("text")]);
  });

  it("asks the terminal directly over SSH", () => {
    installTools(0);
    process.env.SSH_CONNECTION = "1.2.3.4 5 6.7.8.9 22";
    const terminal: string[] = [];
    copyToClipboard("remote", (data) => terminal.push(data));
    expect(terminal).toEqual(["\x1b]52;c;cmVtb3Rl\x07"]);
    expect(fs.existsSync(out)).toBe(false);
  });
});
