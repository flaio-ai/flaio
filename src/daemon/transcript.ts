// ---------------------------------------------------------------------------
// Incremental reader of a Claude Code transcript (transcript_path, JSONL,
// append-only). The format is internal and undocumented, so every field is
// read defensively and unknown lines are skipped (F3 spike, Q5).
//
// What leaves the machine is only capped excerpts (ObservedTranscriptEvent)
// and numbers (model, cost, lines). The transcript itself stays local.
// ---------------------------------------------------------------------------

import fsp from "node:fs/promises";
import { LIVE_SESSION_LIMITS, type ObservedTranscriptEvent } from "../contracts/live-sessions.js";

/** Most bytes read per pass; the rest is read on the next pass. */
export const TRANSCRIPT_READ_CHUNK = 2 * 1024 * 1024;

export interface TranscriptMetadata {
  model?: string;
  costUsd?: number;
  linesAdded?: number;
  linesRemoved?: number;
  durationMs?: number;
}

export interface TranscriptChunk {
  events: ObservedTranscriptEvent[];
  metadata: TranscriptMetadata;
  /** Byte offset to continue from (just after the last complete line read). */
  offset: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function cap(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > LIVE_SESSION_LIMITS.transcriptText
    ? trimmed.slice(0, LIVE_SESSION_LIMITS.transcriptText - 1) + "…"
    : trimmed;
}

function timeOf(line: Record<string, unknown>, fallback: number): number {
  const ts = typeof line.timestamp === "string" ? Date.parse(line.timestamp) : NaN;
  return Number.isFinite(ts) ? ts : fallback;
}

const TOOL_DESCRIPTION_KEYS = ["command", "file_path", "path", "url", "pattern", "description", "prompt"] as const;

/** One line for a tool call: the command, the path, or a description. */
export function describeToolUse(name: string, input: unknown): string {
  if (!isRecord(input)) return name;
  const described = TOOL_DESCRIPTION_KEYS.map((key) => input[key]).find(
    (value): value is string => typeof value === "string" && value.trim() !== "",
  );
  if (described !== undefined) return `${name}: ${described.trim().split("\n")[0]}`;
  if (Array.isArray(input.questions) && isRecord(input.questions[0]) && typeof input.questions[0].question === "string") {
    return `${name}: ${input.questions[0].question}`;
  }
  return name;
}

/** The text blocks of a message content, joined; "" for anything else. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is Record<string, unknown> => isRecord(b) && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("\n");
}

/** User-visible text of a user line; null for tool results, meta lines and command wrappers. */
function userText(message: Record<string, unknown>): string | null {
  const text = contentText(message.content).trim();
  if (!text) return null;
  // Slash-command wrappers and hook/system injections are not the user's words.
  if (/^<(command-|local-command|system-reminder|task-notification)/.test(text)) return null;
  return text;
}

interface ParsedLine {
  events: ObservedTranscriptEvent[];
  metadata: TranscriptMetadata;
}

const EMPTY_LINE: ParsedLine = { events: [], metadata: {} };

function parseJsonLine(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** Totals of a cost-state line; the model is the last one used. */
function costStateMetadata(line: Record<string, unknown>): TranscriptMetadata {
  const models = isRecord(line.modelUsage) ? Object.keys(line.modelUsage) : [];
  return {
    costUsd: num(line.totalCostUSD),
    linesAdded: num(line.totalLinesAdded),
    linesRemoved: num(line.totalLinesRemoved),
    durationMs: num(line.totalDuration),
    ...(models.length > 0 ? { model: models[models.length - 1] } : {}),
  };
}

/** The event of one assistant content block, or null for anything else. */
function assistantBlockEvent(block: unknown, id: string, at: number): ObservedTranscriptEvent | null {
  if (!isRecord(block)) return null;
  if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
    return { id, role: "assistant", text: cap(block.text), at };
  }
  if (block.type === "tool_use" && typeof block.name === "string") {
    const toolName = block.name.slice(0, LIVE_SESSION_LIMITS.toolName);
    return { id, role: "tool", toolName, text: cap(describeToolUse(toolName, block.input)), at };
  }
  return null;
}

function assistantModel(message: Record<string, unknown>): TranscriptMetadata {
  const model = message.model;
  return typeof model === "string" && model && !model.startsWith("<") ? { model } : {};
}

function assistantLine(message: Record<string, unknown>, uuid: string, at: number): ParsedLine {
  const metadata = assistantModel(message);
  const content = message.content;
  if (!Array.isArray(content)) return { events: [], metadata };
  const events = content
    .map((block, i) => assistantBlockEvent(block, `${uuid}:${i}`, at))
    .filter((event): event is ObservedTranscriptEvent => event !== null);
  return { events, metadata };
}

function userLine(message: Record<string, unknown>, uuid: string, at: number): ParsedLine {
  const text = userText(message);
  return { events: text ? [{ id: uuid, role: "user", text: cap(text), at }] : [], metadata: {} };
}

/** Events and metadata of one transcript line. */
export function parseTranscriptLine(raw: string, now: number): ParsedLine {
  const line = parseJsonLine(raw);
  if (!isRecord(line)) return { ...EMPTY_LINE };
  if (line.type === "cost-state") return { events: [], metadata: costStateMetadata(line) };
  if (line.isSidechain === true || line.isMeta === true) return { ...EMPTY_LINE };
  const uuid = typeof line.uuid === "string" && line.uuid ? line.uuid.slice(0, 100) : null;
  if (!uuid || !isRecord(line.message)) return { ...EMPTY_LINE };
  const at = timeOf(line, now);
  if (line.type === "user") return userLine(line.message, uuid, at);
  if (line.type === "assistant") return assistantLine(line.message, uuid, at);
  return { ...EMPTY_LINE };
}

const METADATA_KEYS = ["model", "costUsd", "linesAdded", "linesRemoved", "durationMs"] as const;

/** The metadata fields that carry a value (undefined ones would erase earlier values). */
export function definedOnly(meta: TranscriptMetadata): TranscriptMetadata {
  return Object.fromEntries(METADATA_KEYS.filter((key) => meta[key] !== undefined).map((key) => [key, meta[key]]));
}

/** Events and merged metadata of complete transcript lines (blank lines skipped). */
export function parseTranscriptLines(complete: string, now: number): ParsedLine {
  return complete
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => parseTranscriptLine(line, now))
    .reduce<ParsedLine>(
      (acc, parsed) => ({
        events: [...acc.events, ...parsed.events],
        metadata: { ...acc.metadata, ...definedOnly(parsed.metadata) },
      }),
      { events: [], metadata: {} },
    );
}

async function readChunk(fh: fsp.FileHandle, offset: number, now: number): Promise<TranscriptChunk> {
  const { size } = await fh.stat();
  // Truncated or replaced: start again.
  const start = size < offset ? 0 : offset;
  const length = Math.min(size - start, TRANSCRIPT_READ_CHUNK);
  if (length <= 0) return { events: [], metadata: {}, offset: start };
  const buf = Buffer.alloc(length);
  const { bytesRead } = await fh.read(buf, 0, length, start);
  const text = buf.subarray(0, bytesRead).toString("utf-8");
  const lastNl = text.lastIndexOf("\n");
  if (lastNl < 0) {
    // One line longer than the chunk: skip it rather than stall forever.
    return { events: [], metadata: {}, offset: bytesRead === TRANSCRIPT_READ_CHUNK ? start + bytesRead : start };
  }
  const complete = text.slice(0, lastNl);
  return { ...parseTranscriptLines(complete, now), offset: start + Buffer.byteLength(complete, "utf-8") + 1 };
}

/**
 * Read complete lines from `offset`. A partial last line (still being
 * written) is left for the next pass. A missing or unreadable file yields
 * nothing and the same offset.
 */
export async function readTranscriptFrom(filePath: string, offset: number, now = Date.now()): Promise<TranscriptChunk> {
  const unread: TranscriptChunk = { events: [], metadata: {}, offset };
  const fh = await fsp.open(filePath, "r").catch(() => null);
  if (!fh) return unread;
  return readChunk(fh, offset, now)
    .catch(() => unread)
    .finally(() => fh.close().catch(() => {}));
}
