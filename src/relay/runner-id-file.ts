import { readFileSync } from "node:fs";
import { defaultTicketsFilePath } from "./ticket-tracker.js";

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

export function readRunnerId(filePath: string = defaultTicketsFilePath()): string | undefined {
  const text = readText(filePath);
  const parsed = text === null ? null : parseJson(text);
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const runnerId = (parsed as { runnerId?: unknown }).runnerId;
  return typeof runnerId === "string" && runnerId ? runnerId : undefined;
}
