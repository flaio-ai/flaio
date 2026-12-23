// The Idempotency-Key of each create_ticket call whose outcome the caller does
// not know (yet), by the ticket it was for. An agent that calls again for the
// same ticket sends the same key and gets the ticket the first call may have
// created, instead of a second one. In memory only, for at most
// KEPT_KEY_TTL_MS, and bounded.

import { createStore } from "zustand/vanilla";

export const KEPT_KEYS_MAX = 50;
/** Long enough for a person to be asked first; after it, the same words mean another ticket. */
export const KEPT_KEY_TTL_MS = 60 * 60 * 1000;

export interface KeptIdempotencyKeys {
  keyFor(ticket: string): string | null;
  keep(ticket: string, key: string): void;
  drop(ticket: string): void;
}

interface KeptKey {
  ticket: string;
  key: string;
  expiresAt: number;
}

export function createKeptIdempotencyKeys(max: number = KEPT_KEYS_MAX): KeptIdempotencyKeys {
  const store = createStore<{ kept: readonly KeptKey[] }>(() => ({ kept: [] }));
  const current = (): KeptKey[] => store.getState().kept.filter((entry) => entry.expiresAt > Date.now());
  const others = (ticket: string): KeptKey[] => current().filter((entry) => entry.ticket !== ticket);
  return {
    keyFor: (ticket) => current().find((entry) => entry.ticket === ticket)?.key ?? null,
    keep: (ticket, key) => store.setState({ kept: [...others(ticket), { ticket, key, expiresAt: Date.now() + KEPT_KEY_TTL_MS }].slice(-max) }),
    drop: (ticket) => store.setState({ kept: others(ticket) }),
  };
}
