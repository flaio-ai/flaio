import { waitForSocketDrain } from "./socket-drain.js";

export const SOCKET_BACKPRESSURE_BYTES = 256 * 1024;
export const RESYNC_DRAIN_POLL_MS = 100;
export const RESYNC_DRAIN_WAIT_MS = 5_000;

export interface BackpressureResync<K> {
  dropped(key: K): void;
}

interface BackpressureResyncDeps<K> {
  bufferedAmount: () => number;
  resync: (key: K) => Promise<void>;
  isActive: (key: K) => boolean;
  onError: (err: unknown) => void;
  pollMs?: number;
  waitMs?: number;
}

export function isBackedUp(bufferedAmount: number): boolean {
  return bufferedAmount > SOCKET_BACKPRESSURE_BYTES;
}

export function createBackpressureResync<K>({
  bufferedAmount,
  resync,
  isActive,
  onError,
  pollMs = RESYNC_DRAIN_POLL_MS,
  waitMs = RESYNC_DRAIN_WAIT_MS,
}: BackpressureResyncDeps<K>): BackpressureResync<K> {
  const waiting = new Set<K>();
  const release = (key: K): void => {
    // eslint-disable-next-line functional/immutable-data -- in-memory registry of streams waiting to resync
    waiting.delete(key);
  };
  const resyncWhenDrained = (key: K): Promise<void> =>
    waitForSocketDrain(bufferedAmount, { timeoutMs: waitMs, pollMs }).then((drained) => {
      if (!drained && isActive(key)) return resyncWhenDrained(key);
      release(key);
      return drained ? resync(key) : undefined;
    });
  return {
    dropped(key) {
      if (waiting.has(key)) return;
      // eslint-disable-next-line functional/immutable-data -- in-memory registry of streams waiting to resync
      waiting.add(key);
      resyncWhenDrained(key).catch((err: unknown) => {
        release(key);
        onError(err);
      });
    },
  };
}
