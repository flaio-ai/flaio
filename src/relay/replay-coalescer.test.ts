import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createReplayCoalescer } from "./replay-coalescer.js";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("createReplayCoalescer", () => {
  it("runs one replay for requests that arrive within the window", async () => {
    const replay = vi.fn(async () => {});
    const coalescer = createReplayCoalescer(100);

    const first = coalescer.request("s1", replay);
    await vi.advanceTimersByTimeAsync(50);
    const second = coalescer.request("s1", replay);
    await vi.advanceTimersByTimeAsync(50);
    await Promise.all([first, second]);

    expect(replay).toHaveBeenCalledTimes(1);
  });

  it("starts a new replay for a request after the snapshot was taken", async () => {
    const replay = vi.fn(async () => {});
    const coalescer = createReplayCoalescer(100);

    const first = coalescer.request("s1", replay);
    await vi.advanceTimersByTimeAsync(100);
    await first;
    const second = coalescer.request("s1", replay);
    await vi.advanceTimersByTimeAsync(100);
    await second;

    expect(replay).toHaveBeenCalledTimes(2);
  });

  it("keeps sessions apart", async () => {
    const replay = vi.fn(async () => {});
    const coalescer = createReplayCoalescer(100);

    const both = Promise.all([coalescer.request("s1", replay), coalescer.request("s2", replay)]);
    await vi.advanceTimersByTimeAsync(100);
    await both;

    expect(replay).toHaveBeenCalledTimes(2);
  });

  it("lets a later request through after a replay fails", async () => {
    const coalescer = createReplayCoalescer(100);
    const failing = coalescer.request("s1", async () => {
      throw new Error("encrypt failed");
    });
    const settled = expect(failing).rejects.toThrow("encrypt failed");
    await vi.advanceTimersByTimeAsync(100);
    await settled;

    const replay = vi.fn(async () => {});
    const next = coalescer.request("s1", replay);
    await vi.advanceTimersByTimeAsync(100);
    await next;
    expect(replay).toHaveBeenCalledTimes(1);
  });
});
