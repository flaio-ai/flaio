// ---------------------------------------------------------------------------
// Tickets this process holds for its orchestrator, at most one per ticket id.
// In memory only: after a restart the relay sends the job again.
// ---------------------------------------------------------------------------

import type { RunJobHandoff } from "../../contracts/board-ticket.js";
import type { RelayRunJobMsg } from "../../relay/relay-protocol.js";

export interface HeldTicket {
  msg: RelayRunJobMsg;
  handoff: RunJobHandoff;
}

interface HeldEntry extends HeldTicket {
  timer: ReturnType<typeof setTimeout>;
}

export class HeldTickets {
  private entries: ReadonlyMap<string, HeldEntry> = new Map();

  /** Hold a ticket, replacing an earlier entry; `onTimeout` runs once unless it is released before. */
  hold(ticket: HeldTicket, timeoutMs: number, onTimeout: () => void): void {
    const ticketId = ticket.msg.ticket.id;
    this.release(ticketId);
    const timer = setTimeout(onTimeout, timeoutMs);
    timer.unref?.();
    this.entries = new Map([...this.entries, [ticketId, { ...ticket, timer }]]);
  }

  /** Stop holding a ticket. Returns what was held, or null. */
  release(ticketId: string): HeldTicket | null {
    const entry = this.entries.get(ticketId);
    if (!entry) return null;
    clearTimeout(entry.timer);
    this.entries = new Map([...this.entries].filter(([id]) => id !== ticketId));
    return { msg: entry.msg, handoff: entry.handoff };
  }

  releaseAll(): void {
    this.tickets().forEach(({ msg }) => this.release(msg.ticket.id));
  }

  get(ticketId: string): HeldTicket | null {
    return this.entries.get(ticketId) ?? null;
  }

  jobIdOf(ticketId: string): string | null {
    return this.entries.get(ticketId)?.msg.job.id ?? null;
  }

  tickets(): HeldTicket[] {
    return [...this.entries.values()];
  }
}
