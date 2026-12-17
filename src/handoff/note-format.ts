// ---------------------------------------------------------------------------
// Handoff note: the request typed into the source session, the delimited
// format the agent answers in, and the parser that turns terminal text back
// into a HandoffNote (src/contracts/handoff.ts).
//
// The request names its two markers in lower case and asks for them in UPPER
// CASE. The terminal echoes the request (often several times, as the agent's
// input box redraws), so the upper-case markers only ever appear in the
// agent's answer and the parser cannot mistake the echo for a note.
// ---------------------------------------------------------------------------

import { randomBytes } from "node:crypto";
import { HandoffNoteSchema, type HandoffNote, type HandoffSource } from "../contracts/handoff.js";
import { stripAnsi } from "../strip-ansi.js";

/** Who wrote a note: the source agent, or Flaio from what it can see (no agent cooperation). */
export type HandoffNoteOrigin = "agent" | "machine";

export const HANDOFF_NOTE_LIMITS = {
  summary: 2000,
  item: 400,
  items: 40,
  files: 100,
  path: 300,
} as const;


type Section = "SUMMARY" | "DONE" | "REMAINING" | "FILES" | "DECISIONS" | "OPEN QUESTIONS";

/** A fresh id for one note request (hex, lower case). */
export function newHandoffNonce(): string {
  return randomBytes(4).toString("hex");
}

/** The marker lines the agent's answer starts and ends with. */
export function handoffMarkers(nonce: string): { begin: string; end: string } {
  const id = nonce.toUpperCase();
  return { begin: `FLAIO-HANDOFF-BEGIN-${id}`, end: `FLAIO-HANDOFF-END-${id}` };
}

/**
 * The request typed into the source session. One line (a newline would submit
 * it early), fixed apart from the nonce.
 */
export function buildNoteRequest(nonce: string): string {
  const id = nonce.toLowerCase();
  return [
    "Flaio handoff request: this task is being handed to another coding agent.",
    "Do not edit files or run commands now.",
    "Reply with one plain-text handoff note and nothing else.",
    `First line: the marker flaio-handoff-begin-${id} written in UPPER CASE.`,
    "Then these six headings, each on its own line, in this order: SUMMARY: DONE: REMAINING: FILES: DECISIONS: OPEN QUESTIONS:",
    "Under SUMMARY write a few sentences on what the task is and where it stands.",
    'Under every other heading write one item per line, each starting with "- " (write "- none" when there is nothing).',
    "FILES lists the paths you created or changed, relative to the working directory.",
    "DECISIONS lists choices already made that the next agent should keep, with the reason.",
    `Last line: the marker flaio-handoff-end-${id} written in UPPER CASE.`,
  ].join(" ");
}

export type ParseNoteResult =
  | { ok: true; note: HandoffNote }
  | { ok: false; reason: "no_markers" | "incomplete" | "invalid" };

// Leading decoration terminal UIs put in front of a message line (box edges,
// the "assistant" dot) and trailing box edges.
const LEADING_DECORATION = /^[\s│┃▌▐⏺●]+/;
const TRAILING_DECORATION = /[\s│┃▌▐]+$/;
const HEADING = /^[*#\s]*(SUMMARY|DONE|REMAINING|FILES|DECISIONS|OPEN QUESTIONS)\s*\**\s*:\s*\**\s*(.*)$/;
const BULLET = /^(?:[-*•–]|\d{1,2}[.)])\s+(.*)$/;
const NOTHING = /^[([]?(?:none|n\/a|nothing|no(?:ne)? yet)[)\]]?\.?$/i;
const CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f]/g;

function cleanLine(line: string): string {
  return line.replace(CONTROL_CHARS, "").replace(LEADING_DECORATION, "").replace(TRAILING_DECORATION, "");
}

function cap(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/** `src/a.ts` out of "`src/a.ts` (new)" or "src/a.ts — added the parser". */
function cleanPath(item: string): string {
  let p = item.trim();
  const ticked = /^`([^`]+)`/.exec(p);
  if (ticked) p = ticked[1];
  else p = p.replace(/\s+(?:[(\-–—:]).*$/, "");
  p = p.replace(/^["']|["']$/g, "").replace(/^\.\//, "");
  return p.length > HANDOFF_NOTE_LIMITS.path ? p.slice(0, HANDOFF_NOTE_LIMITS.path) : p;
}

export type MarkedBlockResult = { ok: true; lines: string[] } | { ok: false; reason: "no_markers" | "incomplete" };

/**
 * The cleaned lines between the last `begin` marker and the first `end`
 * marker after it (ANSI and terminal decoration stripped; the markers
 * themselves removed). Shared by the handoff note and the session summary
 * (src/summaries), which use the same request-and-parse scheme.
 */
export function extractMarkedBlock(text: string, begin: string, end: string): MarkedBlockResult {
  const lines = stripAnsi(text).split(/\r?\n|\r/).map(cleanLine);
  const beginIdx = lines.map((line) => line.includes(begin)).lastIndexOf(true);
  if (beginIdx < 0) return { ok: false, reason: "no_markers" };
  const endOffset = lines.slice(beginIdx).findIndex((line, offset) => {
    // Same line as the begin marker only when it comes after it (unwrapped raw output).
    const from = offset === 0 ? line.indexOf(begin) + begin.length : 0;
    return line.indexOf(end, from) >= 0;
  });
  if (endOffset < 0) return { ok: false, reason: "incomplete" };
  return { ok: true, lines: stripMarkers(lines.slice(beginIdx, beginIdx + endOffset + 1), begin, end) };
}

/** The block's lines without the text up to the begin marker (first line) and from the end marker on (last line). */
function stripMarkers(block: readonly string[], begin: string, end: string): string[] {
  const [first = "", ...rest] = block;
  const afterBegin = [first.slice(first.indexOf(begin) + begin.length), ...rest];
  const last = afterBegin[afterBegin.length - 1] ?? "";
  const endAt = last.indexOf(end);
  return endAt >= 0 ? [...afterBegin.slice(0, -1), last.slice(0, endAt)] : afterBegin;
}

/**
 * Parse the agent's note out of terminal text (ANSI is stripped here). The
 * note is the text between the last begin marker and the first end marker
 * after it. Lists tolerate wrapped lines; "none" items are dropped.
 */
export function parseHandoffNote(text: string, nonce: string, source: HandoffSource): ParseNoteResult {
  const { begin, end } = handoffMarkers(nonce);
  const block = extractMarkedBlock(text, begin, end);
  if (!block.ok) return block;
  const body = block.lines;

  const summary: string[] = [];
  const lists: Record<Exclude<Section, "SUMMARY">, string[]> = {
    DONE: [],
    REMAINING: [],
    FILES: [],
    DECISIONS: [],
    "OPEN QUESTIONS": [],
  };
  let section: Section | null = null;

  const add = (target: Section, value: string, startsItem: boolean): void => {
    const v = value.trim();
    if (!v) return;
    if (target === "SUMMARY") {
      summary.push(v);
      return;
    }
    const list = lists[target];
    if (startsItem || list.length === 0) list.push(v);
    else list[list.length - 1] += ` ${v}`;
  };

  for (const raw of body) {
    const line = raw.trim();
    if (!line) continue;
    const heading = HEADING.exec(line);
    if (heading) {
      section = heading[1] as Section;
      if (heading[2]) {
        const inline = BULLET.exec(heading[2]);
        add(section, inline ? inline[1] : heading[2], true);
      }
      continue;
    }
    if (!section) continue;
    const bullet = BULLET.exec(line);
    add(section, bullet ? bullet[1] : line, !!bullet);
  }

  const items = (list: string[], max: number): string[] =>
    list
      .map((i) => cap(i, HANDOFF_NOTE_LIMITS.item))
      .filter((i) => i && !NOTHING.test(i))
      .slice(0, max);

  const parsed = HandoffNoteSchema.safeParse({
    summary: cap(summary.join(" "), HANDOFF_NOTE_LIMITS.summary),
    done: items(lists.DONE, HANDOFF_NOTE_LIMITS.items),
    remaining: items(lists.REMAINING, HANDOFF_NOTE_LIMITS.items),
    filesTouched: [...new Set(items(lists.FILES, HANDOFF_NOTE_LIMITS.files).map(cleanPath).filter(Boolean))],
    decisions: items(lists.DECISIONS, HANDOFF_NOTE_LIMITS.items),
    openQuestions: items(lists["OPEN QUESTIONS"], HANDOFF_NOTE_LIMITS.items),
    source,
  });
  return parsed.success ? { ok: true, note: parsed.data } : { ok: false, reason: "invalid" };
}

function mdList(title: string, items: string[]): string[] {
  return [`**${title}:**`, ...(items.length > 0 ? items.map((i) => `- ${i}`) : ["- none"])];
}

/** The note as markdown: the ticket workspace's progress.md entry and the body of the brief. */
export function renderHandoffNote(note: HandoffNote, origin: HandoffNoteOrigin): string {
  const { driver, model, sessionId } = note.source;
  const by =
    origin === "agent"
      ? "written by the source agent"
      : "machine-assembled by Flaio (the source agent did not write it)";
  return [
    `**Handoff from ${driver}${model ? ` (${model})` : ""}, Flaio session ${sessionId}** — ${by}`,
    "",
    `**Summary:** ${note.summary}`,
    "",
    ...mdList("Done", note.done),
    "",
    ...mdList("Remaining", note.remaining),
    "",
    ...mdList("Files touched", note.filesTouched),
    "",
    ...mdList("Decisions", note.decisions),
    "",
    ...mdList("Open questions", note.openQuestions),
  ].join("\n");
}
