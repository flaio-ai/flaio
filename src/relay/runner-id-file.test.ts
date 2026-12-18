import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cachedRunnerId, getOrCreateRunnerId, readRunnerId, runnerIdFilePath } from "./runner-id-file.js";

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

describe("getOrCreateRunnerId", () => {
  const dirs: string[] = [];
  const freshDir = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "flaio-runner-id-"));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

  it("creates a private runner-id file next to tickets.json when none exists", () => {
    const tickets = path.join(freshDir(), "nested", "tickets.json");
    const id = getOrCreateRunnerId(tickets);
    expect(id).toMatch(/^runner-/);
    const file = runnerIdFilePath(tickets);
    expect(path.basename(file)).toBe("runner-id");
    expect(readFileSync(file, "utf-8").trim()).toBe(id);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(existsSync(tickets)).toBe(false);
    expect(readdirSync(path.dirname(file))).toEqual(["runner-id"]);
  });

  it("returns the same id on every call", () => {
    const tickets = path.join(freshDir(), "tickets.json");
    expect(getOrCreateRunnerId(tickets)).toBe(getOrCreateRunnerId(tickets));
  });

  it("returns the id already in the file", () => {
    const dir = freshDir();
    writeFileSync(path.join(dir, "runner-id"), "runner-existing\n");
    expect(getOrCreateRunnerId(path.join(dir, "tickets.json"))).toBe("runner-existing");
  });

  it("migrates the legacy id from tickets.json", () => {
    const dir = freshDir();
    const tickets = path.join(dir, "tickets.json");
    writeFileSync(tickets, JSON.stringify({ version: 1, runnerId: "runner-legacy", tickets: {} }));
    expect(getOrCreateRunnerId(tickets)).toBe("runner-legacy");
    expect(readFileSync(path.join(dir, "runner-id"), "utf-8").trim()).toBe("runner-legacy");
  });

  it("prefers the runner-id file over a legacy id in tickets.json", () => {
    const dir = freshDir();
    const tickets = path.join(dir, "tickets.json");
    writeFileSync(tickets, JSON.stringify({ version: 1, runnerId: "runner-legacy", tickets: {} }));
    writeFileSync(path.join(dir, "runner-id"), "runner-winner\n");
    expect(getOrCreateRunnerId(tickets)).toBe("runner-winner");
  });

  it("replaces a corrupt runner-id file with a usable id", () => {
    const dir = freshDir();
    writeFileSync(path.join(dir, "runner-id"), "   \n");
    const id = getOrCreateRunnerId(path.join(dir, "tickets.json"));
    expect(id).toMatch(/^runner-/);
    expect(readFileSync(path.join(dir, "runner-id"), "utf-8").trim()).toBe(id);
  });

  it("returns an in-memory id without throwing when the file cannot be stored", () => {
    const dir = freshDir();
    writeFileSync(path.join(dir, "blocker"), "x");
    const id = getOrCreateRunnerId(path.join(dir, "blocker", "tickets.json"));
    expect(id).toMatch(/^runner-/);
  });

  it("returns an in-memory id without throwing when runner-id is a directory", () => {
    const dir = freshDir();
    mkdirSync(path.join(dir, "runner-id"));
    expect(getOrCreateRunnerId(path.join(dir, "tickets.json"))).toMatch(/^runner-/);
  });
});

describe("cachedRunnerId", () => {
  it("reads once and keeps returning the first id", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "flaio-runner-id-"));
    const tickets = path.join(dir, "tickets.json");
    const runnerId = cachedRunnerId(tickets);
    const first = runnerId();
    writeFileSync(path.join(dir, "runner-id"), "runner-changed\n");
    expect(runnerId()).toBe(first);
    rmSync(dir, { recursive: true, force: true });
  });
});
