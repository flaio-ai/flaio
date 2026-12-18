import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getConfigDir } from "../config/config.js";
import { makeDebugLog } from "../connectors/debug.js";

const debugLog = makeDebugLog("runner-id");

const RUNNER_ID_FILE_NAME = "runner-id";
const MAX_RUNNER_ID_LENGTH = 200;

export function defaultTicketsFilePath(): string {
  return path.join(getConfigDir(), "tickets.json");
}

export function runnerIdFilePath(ticketsFilePath: string): string {
  return path.join(path.dirname(ticketsFilePath), RUNNER_ID_FILE_NAME);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function readText(filePath: string): string | null {
  try {
    return readFileSync(filePath, "utf-8");
  } catch {
    return null;
  }
}

function validRunnerId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= MAX_RUNNER_ID_LENGTH && !/\s/.test(trimmed) ? trimmed : undefined;
}

export function readRunnerId(ticketsFilePath: string = defaultTicketsFilePath()): string | undefined {
  const text = readText(ticketsFilePath);
  const parsed = text === null ? null : parseJson(text);
  if (typeof parsed !== "object" || parsed === null) return undefined;
  return validRunnerId((parsed as { runnerId?: unknown }).runnerId);
}

function readRunnerIdFile(filePath: string): string | undefined {
  const text = readText(filePath);
  return text === null ? undefined : validRunnerId(text);
}

function isAlreadyExists(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "EEXIST";
}

function publishExclusively(filePath: string, runnerId: string): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const staged = path.join(dir, `.${RUNNER_ID_FILE_NAME}.${process.pid}.${randomUUID()}.tmp`);
  writeFileSync(staged, `${runnerId}\n`, { mode: 0o600, flag: "wx" });
  try {
    linkSync(staged, filePath);
  } catch (err) {
    if (!isAlreadyExists(err)) throw err;
    if (readRunnerIdFile(filePath) === undefined) renameSync(staged, filePath);
  } finally {
    rmSync(staged, { force: true });
  }
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function getOrCreateRunnerId(ticketsFilePath: string = defaultTicketsFilePath()): string {
  const filePath = runnerIdFilePath(ticketsFilePath);
  const existing = readRunnerIdFile(filePath);
  if (existing) return existing;
  const candidate = readRunnerId(ticketsFilePath) ?? `runner-${randomUUID()}`;
  try {
    publishExclusively(filePath, candidate);
  } catch (err) {
    debugLog(`could not store runner id in ${filePath}: ${describeError(err)}`);
    return candidate;
  }
  return readRunnerIdFile(filePath) ?? candidate;
}

export function cachedRunnerId(ticketsFilePath?: string): () => string {
  const cache = new Map<"id", string>();
  return () => {
    const known = cache.get("id");
    if (known) return known;
    const created = getOrCreateRunnerId(ticketsFilePath);
    // eslint-disable-next-line functional/immutable-data -- edge state: the daemon's cached runner id
    cache.set("id", created);
    return created;
  };
}
