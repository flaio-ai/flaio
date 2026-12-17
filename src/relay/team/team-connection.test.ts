import { afterEach, describe, expect, it, vi } from "vitest";
import { openSocket, Reconnector } from "./team-connection.js";

afterEach(() => vi.useRealTimers());

describe("Reconnector", () => {
  it("doubles the delay per attempt, keeps one timer, and starts over after reset", () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const reconnector = new Reconnector(100, run);
    reconnector.schedule();
    reconnector.schedule();
    vi.advanceTimersByTime(100);
    expect(run).toHaveBeenCalledTimes(1);
    reconnector.schedule();
    vi.advanceTimersByTime(199);
    expect(run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(2);
    reconnector.reset();
    reconnector.schedule();
    vi.advanceTimersByTime(100);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("does nothing once cancelled", () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const reconnector = new Reconnector(100, run);
    reconnector.schedule();
    reconnector.cancel();
    vi.advanceTimersByTime(10_000);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("openSocket", () => {
  it("reports an invalid relay URL instead of throwing", () => {
    expect(openSocket("not a url")).toEqual({ error: expect.any(String) });
  });
});
