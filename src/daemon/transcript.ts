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

/** One line for a tool call: the command, the path, or a description. */
export function describeToolUse(name: string, input: unknown): string {
  if (!isRecord(input)) return name;
  for (const key of ["command", "file_path", "path", "url", "pattern", "description", "prompt"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return `${name}: ${value.trim().split("\n")[0]}`;
  }
  if (Array.isArray(input.questions) && isRecord(input.questions[0]) && typeof input.questions[0].question === "string") {
    return `${name}: ${input.questions[0].question}`;
  }
  return name;
}

/** User-visible text of a user line; null for tool results, meta lines and command wrappers. */
function userText(message: Record<string, unknown>): string | null {
  const content = message.content;
  let text = "";
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    text = content
      .filter((b): b is Record<string, unknown> => isRecord(b) && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text as string)
      .join("\n");
  }
  text = text.trim();
  if (!text) return null;
  // Slash-command wrappers and hook/system injections are not the user's words.
  if (/^<(command-|local-command|system-reminder|task-notification)/.test(text)) return null;
  return text;
}

/** Events and metadata of one transcript line. */
export function parseTranscriptLine(
  raw: string,
  now: number,
): { events: ObservedTranscriptEvent[]; metadata: TranscriptMetadata } {
  const out = { events: [] as ObservedTranscriptEvent[], metadata: {} as TranscriptMetadata };
  let line: unknown;
  try {
    line = JSON.parse(raw);
  } catch {
    return out;
  }
  if (!isRecord(line)) return out;

  if (line.type === "cost-state") {
    out.metadata.costUsd = num(line.totalCostUSD);
    out.metadata.linesAdded = num(line.totalLinesAdded);
    out.metadata.linesRemoved = num(line.totalLinesRemoved);
    out.metadata.durationMs = num(line.totalDuration);
    if (isRecord(line.modelUsage)) {
      const models = Object.keys(line.modelUsage);
      if (models.length > 0) out.metadata.model = models[models.length - 1];
    }
    return out;
  }

  if (line.isSidechain === true || line.isMeta === true) return out;
  const uuid = typeof line.uuid === "string" && line.uuid ? line.uuid.slice(0, 100) : null;
  if (!uuid || !isRecord(line.message)) return out;
  const at = timeOf(line, now);

  if (line.type === "user") {
    const text = userText(line.message);
    if (text) out.events.push({ id: uuid, role: "user", text: cap(text), at });
    return out;
  }

  if (line.type === "assistant") {
    if (typeof line.message.model === "string" && line.message.model && !line.message.model.startsWith("<")) {
      out.metadata.model = line.message.model;
    }
    const content = line.message.content;
    if (!Array.isArray(content)) return out;
    content.forEach((block, i) => {
      if (!isRecord(block)) return;
      if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        out.events.push({ id: `${uuid}:${i}`, role: "assistant", text: cap(block.text), at });
      } else if (block.type === "tool_use" && typeof block.name === "string") {
        const toolName = block.name.slice(0, LIVE_SESSION_LIMITS.toolName);
        out.events.push({ id: `${uuid}:${i}`, role: "tool", toolName, text: cap(describeToolUse(toolName, block.input)), at });
      }
    });
  }
  return out;
}

/**
 * Read complete lines from `offset`. A partial last line (still being
 * written) is left for the next pass. A missing or unreadable file yields
 * nothing and the same offset.
 */
export async function readTranscriptFrom(filePath: string, offset: number, now = Date.now()): Promise<TranscriptChunk> {
  const result: TranscriptChunk = { events: [], metadata: {}, offset };
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(filePath, "r");
    const { size } = await fh.stat();
    // Truncated or replaced: start again.
    const start = size < offset ? 0 : offset;
    const length = Math.min(size - start, TRANSCRIPT_READ_CHUNK);
    if (length <= 0) return { ...result, offset: start };
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, start);
    const text = buf.subarray(0, bytesRead).toString("utf-8");
    const lastNl = text.lastIndexOf("\n");
    if (lastNl < 0) {
      // One line longer than the chunk: skip it rather than stall forever.
      return bytesRead === TRANSCRIPT_READ_CHUNK ? { ...result, offset: start + bytesRead } : { ...result, offset: start };
    }
    const complete = text.slice(0, lastNl);
    result.offset = start + Buffer.byteLength(complete, "utf-8") + 1;
    for (const line of complete.split("\n")) {
      if (!line.trim()) continue;
      const parsed = parseTranscriptLine(line, now);
      result.events.push(...parsed.events);
      result.metadata = { ...result.metadata, ...definedOnly(parsed.metadata) };
    }
    return result;
  } catch {
    return result;
  } finally {
    await fh?.close().catch(() => {});
  }
}

function definedOnly(meta: TranscriptMetadata): TranscriptMetadata {
  const out: TranscriptMetadata = {};
  if (meta.model !== undefined) out.model = meta.model;
  if (meta.costUsd !== undefined) out.costUsd = meta.costUsd;
  if (meta.linesAdded !== undefined) out.linesAdded = meta.linesAdded;
  if (meta.linesRemoved !== undefined) out.linesRemoved = meta.linesRemoved;
  if (meta.durationMs !== undefined) out.durationMs = meta.durationMs;
  return out;
}
