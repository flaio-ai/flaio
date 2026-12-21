export const REPLAY_COALESCE_MS = 100;

export interface ReplayCoalescer {
  request(sessionId: string, replay: () => Promise<void>): Promise<void>;
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function createReplayCoalescer(windowMs: number = REPLAY_COALESCE_MS): ReplayCoalescer {
  const pending = new Map<string, Promise<void>>();
  return {
    request(sessionId, replay) {
      const existing = pending.get(sessionId);
      if (existing) return existing;
      const scheduled = wait(windowMs).then(() => {
        // eslint-disable-next-line functional/immutable-data -- in-memory registry of replays waiting for their snapshot
        pending.delete(sessionId);
        return replay();
      });
      // eslint-disable-next-line functional/immutable-data -- in-memory registry of replays waiting for their snapshot
      pending.set(sessionId, scheduled);
      return scheduled;
    },
  };
}
