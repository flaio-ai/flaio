// ---------------------------------------------------------------------------
// What a read-only watch of a teammate's session renders: their terminal
// (a small headless xterm fed with their PTY output) or, for an observed
// session, the conversation excerpts the daemon reports.
//
// Memory: the CLI has a history of memory pressure, and a teammate's output
// is not ours to keep. The terminal has a short scrollback, writes are parsed
// at once (no growing write queue), oversized chunks are dropped, and the
// transcript keeps a bounded number of events and bytes, dropping the oldest.
// ---------------------------------------------------------------------------

import { XtermBridge } from "../../terminal/xterm-bridge.js";
import { ScreenBuffer, type ScreenContent } from "../../terminal/screen-buffer.js";
import type { ObservedTranscriptEvent } from "../../contracts/live-sessions.js";

/** Lines kept above the screen of a watched terminal. */
export const REMOTE_SCROLLBACK = 200;
/** Largest single output chunk accepted (bytes of text); bigger ones are dropped. */
export const REMOTE_CHUNK_MAX = 256 * 1024;
/** Output waiting in xterm's queue (only when it cannot parse synchronously). */
export const REMOTE_PENDING_MAX = 1024 * 1024;

export class RemoteScreen {
  private readonly bridge: XtermBridge;
  private readonly buffer: ScreenBuffer;
  private pendingBytes = 0;
  private disposed = false;
  /** Chunks dropped because they were too large or the queue was full. */
  dropped = 0;

  constructor(cols: number, rows: number, options: { scrollback?: number; fps?: number } = {}) {
    this.bridge = new XtermBridge(cols, rows, options.scrollback ?? REMOTE_SCROLLBACK);
    this.buffer = new ScreenBuffer(options.fps ?? 10);
    this.buffer.start(() => this.bridge.extractGrid());
  }

  get cols(): number {
    return this.bridge.cols;
  }

  get rows(): number {
    return this.bridge.rows;
  }

  /** Feed output. Returns false when the chunk was dropped. */
  write(text: string): boolean {
    if (this.disposed) return false;
    if (text.length > REMOTE_CHUNK_MAX || this.pendingBytes + text.length > REMOTE_PENDING_MAX) {
      this.dropped += 1;
      return false;
    }
    if (!this.bridge.writeSync(text)) {
      // xterm internals changed: fall back to its queue, but keep it bounded.
      this.pendingBytes += text.length;
      this.bridge.write(text, () => {
        this.pendingBytes = Math.max(0, this.pendingBytes - text.length);
        this.buffer.markDirty();
      });
      return true;
    }
    this.buffer.markDirty();
    return true;
  }

  /** Count a chunk dropped outside the screen (it arrived before the key, or the queue was full). */
  countDropped(): number {
    this.dropped += 1;
    return this.dropped;
  }

  /** The owner resized their terminal. */
  resize(cols: number, rows: number): void {
    if (this.disposed) return;
    this.bridge.resize(cols, rows);
    this.buffer.markDirty();
  }

  getContent(): ScreenContent {
    return this.buffer.getContent();
  }

  onChange(listener: (content: ScreenContent) => void): () => void {
    return this.buffer.onChange(listener);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.buffer.stop();
    this.bridge.dispose();
  }
}

/** Events kept for an observed session's conversation view. */
export const TRANSCRIPT_EVENT_LIMIT = 200;
/** Text bytes kept for it. */
export const TRANSCRIPT_BYTES_LIMIT = 256 * 1024;

/** Text bytes of a list of events. */
export function transcriptBytes(events: readonly ObservedTranscriptEvent[]): number {
  return events.reduce((total, event) => total + event.text.length, 0);
}

/** `events` with each of `batch` replacing the event of the same id, or appended. */
export function upsertEvents(
  events: readonly ObservedTranscriptEvent[],
  batch: readonly ObservedTranscriptEvent[],
): ObservedTranscriptEvent[] {
  return batch.reduce<ObservedTranscriptEvent[]>((list, event) => {
    const index = list.findIndex((e) => e.id === event.id);
    return index >= 0 ? list.map((e, i) => (i === index ? event : e)) : [...list, event];
  }, [...events]);
}

/** How many of the oldest events go so the rest fit the caps (the newest always stays). */
function oldestToDrop(events: readonly ObservedTranscriptEvent[], bytes: number, maxEvents: number, maxBytes: number, dropped = 0): number {
  const remaining = events.length - dropped;
  const overCap = remaining > maxEvents || (bytes > maxBytes && remaining > 1);
  if (!overCap) return dropped;
  return oldestToDrop(events, bytes - (events[dropped]?.text.length ?? 0), maxEvents, maxBytes, dropped + 1);
}

/** Events in time order, the oldest dropped past `maxEvents` events or `maxBytes` bytes. */
export function capTranscript(
  events: readonly ObservedTranscriptEvent[],
  maxEvents: number,
  maxBytes: number,
): ObservedTranscriptEvent[] {
  const ordered = [...events].sort((a, b) => a.at - b.at);
  return ordered.slice(oldestToDrop(ordered, transcriptBytes(ordered), maxEvents, maxBytes));
}

type TranscriptListener = (events: readonly ObservedTranscriptEvent[]) => void;

/** An observed session's conversation: upserted by event id, oldest dropped past the caps. */
export class TranscriptLog {
  private events: readonly ObservedTranscriptEvent[] = [];
  private bytes = 0;
  private listeners: ReadonlySet<TranscriptListener> = new Set();

  constructor(
    private readonly maxEvents = TRANSCRIPT_EVENT_LIMIT,
    private readonly maxBytes = TRANSCRIPT_BYTES_LIMIT,
  ) {}

  add(batch: readonly ObservedTranscriptEvent[]): void {
    if (batch.length === 0) return;
    this.events = capTranscript(upsertEvents(this.events, batch), this.maxEvents, this.maxBytes);
    this.bytes = transcriptBytes(this.events);
    this.listeners.forEach((listener) => listener(this.events));
  }

  list(): readonly ObservedTranscriptEvent[] {
    return this.events;
  }

  get size(): number {
    return this.events.length;
  }

  get byteSize(): number {
    return this.bytes;
  }

  onChange(listener: TranscriptListener): () => void {
    this.listeners = new Set([...this.listeners, listener]);
    return () => {
      this.listeners = new Set([...this.listeners].filter((l) => l !== listener));
    };
  }

  clear(): void {
    this.events = [];
    this.bytes = 0;
    this.listeners = new Set();
  }
}
