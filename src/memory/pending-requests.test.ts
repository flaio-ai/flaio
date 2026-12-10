import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRequestError, PendingRequests } from "./pending-requests.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("PendingRequests", () => {
  it("resolves the request that has the answered id, and only that one", async () => {
    let n = 0;
    const requests = new PendingRequests<string>(() => `r${++n}`);
    const a = requests.open(1000, "timeout");
    const b = requests.open(1000, "timeout");
    expect([a.requestId, b.requestId]).toEqual(["r1", "r2"]);

    expect(requests.settle("r2", "second")).toBe(true);
    await expect(b.promise).resolves.toBe("second");
    expect(requests.size).toBe(1);

    expect(requests.settle("r1", "first")).toBe(true);
    await expect(a.promise).resolves.toBe("first");
    expect(requests.size).toBe(0);
  });

  it("ignores an answer nobody waits for: unknown id or a repeat", async () => {
    const requests = new PendingRequests<string>(() => "r1");
    expect(requests.settle("nope", "x")).toBe(false);
    const a = requests.open(1000, "timeout");
    expect(requests.settle("r1", "once")).toBe(true);
    expect(requests.settle("r1", "twice")).toBe(false);
    await expect(a.promise).resolves.toBe("once");
  });

  it("rejects with the timeout message when no answer arrives in time", async () => {
    const requests = new PendingRequests<string>(() => "r1");
    const a = requests.open(1000, "no answer");
    const outcome = expect(a.promise).rejects.toThrow(new MemoryRequestError("no answer"));
    await vi.advanceTimersByTimeAsync(999);
    expect(requests.size).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await outcome;
    expect(requests.size).toBe(0);
    // The answer that comes too late is dropped.
    expect(requests.settle("r1", "late")).toBe(false);
  });

  it("does not time out a request that was answered", async () => {
    const requests = new PendingRequests<string>(() => "r1");
    const a = requests.open(1000, "no answer");
    requests.settle("r1", "ok");
    await vi.advanceTimersByTimeAsync(5000);
    await expect(a.promise).resolves.toBe("ok");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fails every open request at once", async () => {
    let n = 0;
    const requests = new PendingRequests<string>(() => `r${++n}`);
    const a = requests.open(1000, "timeout");
    const b = requests.open(1000, "timeout");
    const outcomes = Promise.all([
      expect(a.promise).rejects.toThrow("gone"),
      expect(b.promise).rejects.toThrow("gone"),
    ]);
    requests.failAll("gone");
    await outcomes;
    expect(requests.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("generates distinct ids by default", () => {
    const requests = new PendingRequests<string>();
    const a = requests.open(1000, "t");
    const b = requests.open(1000, "t");
    expect(a.requestId).not.toBe(b.requestId);
    requests.failAll("done");
    a.promise.catch(() => {});
    b.promise.catch(() => {});
  });
});
