// The Idempotency-Key of each create_ticket call whose outcome is unknown, by
// the ticket it was for. An agent that calls again for the same ticket sends
// the same key and gets the ticket the first call may have created, instead of
// a second one. In memory only, for the life of the process, and bounded.

import { createStore } from "zustand/vanilla";

export const KEPT_KEYS_MAX = 50;

export interface KeptIdempotencyKeys {
  keyFor(ticket: string): string | null;
  keep(ticket: string, key: string): void;
  drop(ticket: string): void;
}

interface KeptKey {
  ticket: string;
  key: string;
}

export function createKeptIdempotencyKeys(max: number = KEPT_KEYS_MAX): KeptIdempotencyKeys {
  const store = createStore<{ kept: readonly KeptKey[] }>(() => ({ kept: [] }));
  const others = (ticket: string): KeptKey[] => store.getState().kept.filter((entry) => entry.ticket !== ticket);
  return {
    keyFor: (ticket) => store.getState().kept.find((entry) => entry.ticket === ticket)?.key ?? null,
    keep: (ticket, key) => store.setState({ kept: [...others(ticket), { ticket, key }].slice(-max) }),
    drop: (ticket) => store.setState({ kept: others(ticket) }),
  };
}
