// ---------------------------------------------------------------------------
// Which team notes each session used, for ./team-memory.ts: search hits and
// citations go to the usage reporter (cli_memory_usage) and the context
// tracker (TUI). It also remembers the ids search returned to each session,
// because those are citable besides the delivered set.
// ---------------------------------------------------------------------------

import type { TeamMemoryItem } from "../contracts/supervisor.js";
import { makeDebugLog } from "../connectors/debug.js";
import type { ContextTrackerStore } from "./context-tracker.js";
import { splitCitedIds, type CiteResult } from "./team-memory-outcomes.js";
import type { MemoryUsageReporter } from "./usage-reporter.js";

const debugLog = makeDebugLog("memory");

export class SessionNoteUses {
  /** sessionId -> ids search_team_memory returned to it. Replaced, never changed in place. */
  private found: ReadonlyMap<string, ReadonlySet<string>> = new Map();

  constructor(
    private readonly usage: MemoryUsageReporter,
    private readonly tracker: ContextTrackerStore | undefined,
  ) {}

  /** Search hits count as used by the calling session; returns `entries` unchanged. */
  recordHits(sessionId: string | null, entries: TeamMemoryItem[]): TeamMemoryItem[] {
    if (!sessionId || entries.length === 0) return entries;
    const ids = entries.map((e) => e.id);
    const found = new Set([...(this.found.get(sessionId) ?? []), ...ids]);
    this.found = new Map([...this.found, [sessionId, found]]);
    this.usage.record(sessionId, ids, "search");
    this.tracker?.getState().recordUse(sessionId, ids, "search", { items: entries });
    return entries;
  }

  /** Record the ids the session was delivered (`deliveredIds`) or found with search; the rest come back unknown. */
  cite(sessionId: string, deliveredIds: readonly string[], ids: readonly string[], why: string): CiteResult {
    const known = new Set([...deliveredIds, ...(this.found.get(sessionId) ?? [])]);
    const { recorded, unknown } = splitCitedIds(ids, known);
    if (recorded.length > 0) {
      this.usage.record(sessionId, recorded, "cited", why);
      this.tracker?.getState().recordUse(sessionId, recorded, "cited", { why });
    }
    debugLog(`cite_team_memory ${sessionId}: ${recorded.length} recorded, ${unknown.length} unknown`);
    return { recorded, unknown };
  }

  /** The session closed: report what it used and forget what it found. */
  sessionClosed(sessionId: string): void {
    this.usage.sessionClosed(sessionId);
    this.found = new Map([...this.found].filter(([id]) => id !== sessionId));
  }

  /** Drop unsent usage and every found set (logout, memory switched off). */
  forgetAll(): void {
    this.usage.clear();
    this.found = new Map();
  }
}
