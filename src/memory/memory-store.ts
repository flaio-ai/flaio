// ---------------------------------------------------------------------------
// Team memory store (stream E)
//
// Active team memory entries the relay delivered (relay_team_memory), kept
// per Flaio session. Each delivery replaces the previous set of its session;
// the set is dropped when the session closes.
//
// The last set delivered for a working directory is also remembered, for the
// lifetime of the process: repository detection only happens after a session
// has started, so a session can never have its own entries at spawn time. A
// later session started in the same directory gets the remembered set in its
// system prompt (see ./session-spawn.ts). Nothing is written to disk.
// ---------------------------------------------------------------------------

import path from "node:path";
import { isPrivateTeamMemoryItem, type TeamMemoryItem } from "../contracts/supervisor.js";

export interface DeliveredMemory {
  orgId: string;
  /** "owner/name" */
  repoFullName: string;
  /** Active entries, narrowest layer first (the order the relay sent). */
  entries: readonly TeamMemoryItem[];
  /** epoch ms the set arrived */
  receivedAt: number;
  /** The relay's prompt text of exactly these entries; absent from older relays. */
  prompt?: string;
}

/** Working directories whose last set is remembered. */
export const MEMORY_CWD_CACHE_MAX = 10;

function withoutPrompt(memory: DeliveredMemory): DeliveredMemory {
  const { prompt: _prompt, ...rest } = memory;
  return rest;
}

export class TeamMemoryStore {
  private readonly bySession = new Map<string, DeliveredMemory>();
  /** Insertion order = least recently delivered first. */
  private readonly byCwd = new Map<string, DeliveredMemory>();

  /** Replace the set of a session. `cwd` = the session's working directory, when known. */
  setForSession(sessionId: string, memory: DeliveredMemory, cwd?: string | null): void {
    this.bySession.set(sessionId, memory);
    if (!cwd) return;
    const key = path.resolve(cwd);
    this.byCwd.delete(key);
    this.byCwd.set(key, memory);
    while (this.byCwd.size > MEMORY_CWD_CACHE_MAX) {
      const oldest = this.byCwd.keys().next().value;
      if (oldest === undefined) break;
      this.byCwd.delete(oldest);
    }
  }

  getForSession(sessionId: string): DeliveredMemory | undefined {
    return this.bySession.get(sessionId);
  }

  /**
   * The last set delivered to any session of this process in `cwd`, without
   * private team notes: those were delivered for that session's audience, and
   * a new session gets them only from its own delivery.
   */
  getForCwd(cwd: string): DeliveredMemory | undefined {
    const memory = this.byCwd.get(path.resolve(cwd));
    if (!memory || !memory.entries.some(isPrivateTeamMemoryItem)) return memory;
    // The relay's prompt holds the private notes too: the set is rendered locally instead.
    return { ...withoutPrompt(memory), entries: memory.entries.filter((e) => !isPrivateTeamMemoryItem(e)) };
  }

  /** Drop the set of a closed session. The working directory's set stays for the next session there. */
  clearSession(sessionId: string): void {
    this.bySession.delete(sessionId);
  }

  sessionIds(): string[] {
    return [...this.bySession.keys()];
  }

  /** Drop everything (the user logged out, or memory was switched off). */
  clear(): void {
    this.bySession.clear();
    this.byCwd.clear();
  }
}

// ---- Local search ------------------------------------------------------------

function words(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) ?? [];
}

/**
 * Keyword search over delivered entries: an entry matches when it contains at
 * least one word of the query; more distinct words rank higher, a word in the
 * title counts double, ties keep the delivered (relevance) order.
 */
export function searchEntries(entries: readonly TeamMemoryItem[], query: string, limit: number): TeamMemoryItem[] {
  const terms = [...new Set(words(query))];
  if (terms.length === 0) return [];
  const scored: Array<{ entry: TeamMemoryItem; score: number; index: number }> = [];
  entries.forEach((entry, index) => {
    const title = entry.title.toLowerCase();
    const body = entry.body.toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (title.includes(term)) score += 2;
      else if (body.includes(term)) score += 1;
    }
    if (score > 0) scored.push({ entry, score, index });
  });
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, Math.max(0, limit)).map((s) => s.entry);
}
