export const REPLAY_COALESCE_MS = 100;

export interface ReplayCoalescer<K> {
  request(key: K, replay: () => Promise<void>): Promise<void>;
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function createReplayCoalescer<K>(windowMs: number = REPLAY_COALESCE_MS): ReplayCoalescer<K> {
  const pending = new Map<K, Promise<void>>();
  return {
    request(key, replay) {
      const existing = pending.get(key);
      if (existing) return existing;
      const scheduled = wait(windowMs).then(() => {
        // eslint-disable-next-line functional/immutable-data -- in-memory registry of replays waiting for their snapshot
        pending.delete(key);
        return replay();
      });
      // eslint-disable-next-line functional/immutable-data -- in-memory registry of replays waiting for their snapshot
      pending.set(key, scheduled);
      return scheduled;
    },
  };
}
