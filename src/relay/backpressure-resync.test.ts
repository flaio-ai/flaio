import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBackpressureResync, isBackedUp, SOCKET_BACKPRESSURE_BYTES } from "./backpressure-resync.js";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

function setup(options: { active?: boolean; resync?: () => Promise<void> } = {}) {
  const socket = { buffered: SOCKET_BACKPRESSURE_BYTES * 2 };
  const resync = vi.fn(options.resync ?? (async () => {}));
  const onError = vi.fn();
  const resyncer = createBackpressureResync<string>({
    bufferedAmount: () => socket.buffered,
    resync,
    isActive: () => options.active ?? true,
    onError,
    pollMs: 10,
    waitMs: 50,
  });
  return { socket, resync, onError, resyncer };
}

describe("isBackedUp", () => {
  it("is true only past the backpressure threshold", () => {
    expect(isBackedUp(SOCKET_BACKPRESSURE_BYTES)).toBe(false);
    expect(isBackedUp(SOCKET_BACKPRESSURE_BYTES + 1)).toBe(true);
  });
});

describe("createBackpressureResync", () => {
  it("resyncs once after the socket drains, however many frames were dropped", async () => {
    const { socket, resync, resyncer } = setup();

    resyncer.dropped("s1");
    resyncer.dropped("s1");
    await vi.advanceTimersByTimeAsync(200);
    expect(resync).not.toHaveBeenCalled();

    socket.buffered = 0;
    await vi.advanceTimersByTimeAsync(10);
    expect(resync).toHaveBeenCalledTimes(1);
    expect(resync).toHaveBeenCalledWith("s1");
  });

  it("resyncs again after a later drop", async () => {
    const { socket, resync, resyncer } = setup();
    socket.buffered = 0;

    resyncer.dropped("s1");
    await vi.advanceTimersByTimeAsync(0);
    resyncer.dropped("s1");
    await vi.advanceTimersByTimeAsync(0);

    expect(resync).toHaveBeenCalledTimes(2);
  });

  it("gives up on a stream that is no longer tracked", async () => {
    const { socket, resync, resyncer } = setup({ active: false });

    resyncer.dropped("s1");
    await vi.advanceTimersByTimeAsync(100);
    socket.buffered = 0;
    await vi.advanceTimersByTimeAsync(100);

    expect(resync).not.toHaveBeenCalled();
  });

  it("reports a failed resync and lets the next drop try again", async () => {
    const { socket, resync, onError, resyncer } = setup({
      resync: async () => {
        throw new Error("encrypt failed");
      },
    });
    socket.buffered = 0;

    resyncer.dropped("s1");
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "encrypt failed" }));

    resyncer.dropped("s1");
    await vi.advanceTimersByTimeAsync(0);
    expect(resync).toHaveBeenCalledTimes(2);
  });
});
