import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SHUTDOWN_DRAIN_TIMEOUT_MS, waitForSocketDrain } from "./socket-drain.js";

describe("waitForSocketDrain", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("resolves at once when nothing is buffered", async () => {
    await expect(waitForSocketDrain(() => 0)).resolves.toBe(true);
  });

  it("resolves as soon as the buffer is empty", async () => {
    let buffered = 512;
    const done = waitForSocketDrain(() => buffered, { timeoutMs: 1_000, pollMs: 10 });
    await vi.advanceTimersByTimeAsync(30);
    buffered = 0;
    await vi.advanceTimersByTimeAsync(10);
    await expect(done).resolves.toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up after the timeout, so shutdown is never held for long", async () => {
    const done = waitForSocketDrain(() => 1, { timeoutMs: 200, pollMs: 10 });
    await vi.advanceTimersByTimeAsync(200);
    await expect(done).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(SHUTDOWN_DRAIN_TIMEOUT_MS).toBeLessThanOrEqual(2_000);
  });

  it("does not wait on a socket that cannot be read", async () => {
    await expect(
      waitForSocketDrain(() => {
        throw new Error("closed");
      }),
    ).resolves.toBe(true);
    await expect(waitForSocketDrain(() => 1, { timeoutMs: 0 })).resolves.toBe(false);
  });
});
