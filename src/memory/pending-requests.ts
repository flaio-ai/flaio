// ---------------------------------------------------------------------------
// Request/response matching for the memory messages: cli_memory_search and
// cli_memory_propose carry a requestId, the relay answers with the same id.
// ---------------------------------------------------------------------------

import { randomBytes } from "node:crypto";

export class MemoryRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryRequestError";
  }
}

interface Pending<T> {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class PendingRequests<T> {
  private readonly pending = new Map<string, Pending<T>>();

  constructor(private readonly newId: () => string = () => `mem_${randomBytes(8).toString("hex")}`) {}

  get size(): number {
    return this.pending.size;
  }

  /** Open a request. The promise rejects with `timeoutMessage` when no answer arrives in `timeoutMs`. */
  open(timeoutMs: number, timeoutMessage: string): { requestId: string; promise: Promise<T> } {
    const requestId = this.newId();
    const promise = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new MemoryRequestError(timeoutMessage));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(requestId, { resolve, reject, timer });
    });
    return { requestId, promise };
  }

  /** Deliver the answer of a request. False when nothing waits for it (unknown id, late or repeated answer). */
  settle(requestId: string, value: T): boolean {
    const entry = this.take(requestId);
    if (!entry) return false;
    entry.resolve(value);
    return true;
  }

  /** Fail one request. False when nothing waits for it. */
  fail(requestId: string, message: string): boolean {
    const entry = this.take(requestId);
    if (!entry) return false;
    entry.reject(new MemoryRequestError(message));
    return true;
  }

  /** Fail every open request (the relay connection went away). */
  failAll(message: string): void {
    for (const requestId of [...this.pending.keys()]) this.fail(requestId, message);
  }

  private take(requestId: string): Pending<T> | undefined {
    const entry = this.pending.get(requestId);
    if (!entry) return undefined;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    return entry;
  }
}
