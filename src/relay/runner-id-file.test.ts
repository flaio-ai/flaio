import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readRunnerId } from "./runner-id-file.js";

describe("readRunnerId", () => {
  const dirs: string[] = [];
  const fileWith = (content: string) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "flaio-runner-id-"));
    dirs.push(dir);
    const file = path.join(dir, "tickets.json");
    writeFileSync(file, content);
    return file;
  };
  afterEach(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

  it("reads the runner id from a tickets file", () => {
    expect(readRunnerId(fileWith(JSON.stringify({ version: 1, runnerId: "runner-1", tickets: [] })))).toBe("runner-1");
  });

  it("is undefined when the file is missing", () => {
    expect(readRunnerId(path.join(os.tmpdir(), "flaio-no-such-dir", "tickets.json"))).toBeUndefined();
  });

  it("is undefined for corrupt JSON", () => {
    expect(readRunnerId(fileWith("{not json"))).toBeUndefined();
  });

  it("is undefined when the field is missing or not a string", () => {
    expect(readRunnerId(fileWith(JSON.stringify({ version: 1, tickets: [] })))).toBeUndefined();
    expect(readRunnerId(fileWith(JSON.stringify({ runnerId: 5 })))).toBeUndefined();
    expect(readRunnerId(fileWith("null"))).toBeUndefined();
  });
});
