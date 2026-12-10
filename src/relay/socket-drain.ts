// ---------------------------------------------------------------------------
// Bounded wait for a socket's send buffer to empty before it is closed.
//
// Used on a clean shutdown, after the last messages (session summaries) were
// handed to the WebSocket: the process exits right after the relay client
// stops, and bytes still in the buffer would be lost. The wait is best
// effort: it ends as soon as the buffer is empty and never lasts longer than
// `timeoutMs`, so quitting Flaio is never held up by a slow connection.
// ---------------------------------------------------------------------------

/** Longest time a clean shutdown waits for the last messages to leave. */
export const SHUTDOWN_DRAIN_TIMEOUT_MS = 1_500;

export interface DrainOptions {
  timeoutMs?: number;
  pollMs?: number;
}

/**
 * Resolve when `bufferedAmount()` reaches 0 (true) or after `timeoutMs`
 * (false). A getter that throws counts as nothing left to wait for.
 */
export function waitForSocketDrain(bufferedAmount: () => number, options: DrainOptions = {}): Promise<boolean> {
  const timeoutMs = Math.max(0, options.timeoutMs ?? SHUTDOWN_DRAIN_TIMEOUT_MS);
  const pollMs = Math.max(1, options.pollMs ?? 20);
  const pending = (): boolean => {
    try {
      return bufferedAmount() > 0;
    } catch {
      return false;
    }
  };

  return new Promise<boolean>((resolve) => {
    if (!pending()) {
      resolve(true);
      return;
    }
    if (timeoutMs === 0) {
      resolve(false);
      return;
    }
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (!pending()) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - startedAt >= timeoutMs) {
        clearInterval(timer);
        resolve(false);
      }
    }, pollMs);
  });
}
