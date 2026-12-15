import { describe, expect, it } from "vitest";
import { NoticeRateLimiter, SenderAllowlist, normalizeUserIds } from "./sender-allowlist.js";

describe("normalizeUserIds", () => {
  it("accepts arrays and comma or space separated strings", () => {
    expect(normalizeUserIds(["U1", " u2 "])).toEqual(["U1", "U2"]);
    expect(normalizeUserIds("U1, U2  U3,,")).toEqual(["U1", "U2", "U3"]);
  });

  it("drops duplicates, empties and non-strings", () => {
    expect(normalizeUserIds(["U1", "u1", "", 42, null])).toEqual(["U1"]);
  });

  it("returns an empty list for unsupported input", () => {
    expect(normalizeUserIds(undefined)).toEqual([]);
    expect(normalizeUserIds(null)).toEqual([]);
    expect(normalizeUserIds(7)).toEqual([]);
    expect(normalizeUserIds({ id: "U1" })).toEqual([]);
  });
});

describe("SenderAllowlist", () => {
  it("allows listed ids, case-insensitively", () => {
    const list = new SenderAllowlist(["U123"]);
    expect(list.isConfigured).toBe(true);
    expect(list.decide("U123")).toBe("allowed");
    expect(list.decide("u123")).toBe("allowed");
  });

  it("rejects ids that are not listed and unknown senders", () => {
    const list = new SenderAllowlist(["U123"]);
    expect(list.decide("U999")).toBe("not_allowed");
    expect(list.decide(undefined)).toBe("not_allowed");
    expect(list.decide("")).toBe("not_allowed");
  });

  it("fails closed when nothing is configured", () => {
    const list = new SenderAllowlist([]);
    expect(list.isConfigured).toBe(false);
    expect(list.decide("U123")).toBe("unconfigured");
    expect(new SenderAllowlist(["", "  "]).decide("U123")).toBe("unconfigured");
  });
});

describe("NoticeRateLimiter", () => {
  it("allows one notice per key per window", () => {
    let now = 1_000;
    const limiter = new NoticeRateLimiter(100, () => now);
    expect(limiter.tryAcquire("U1")).toBe(true);
    expect(limiter.tryAcquire("U1")).toBe(false);
    expect(limiter.tryAcquire("U2")).toBe(true);
    now += 99;
    expect(limiter.tryAcquire("U1")).toBe(false);
    now += 1;
    expect(limiter.tryAcquire("U1")).toBe(true);
  });

  it("keeps memory bounded", () => {
    const limiter = new NoticeRateLimiter(1_000_000, () => 0, 2);
    expect(limiter.tryAcquire("a")).toBe(true);
    expect(limiter.tryAcquire("b")).toBe(true);
    expect(limiter.tryAcquire("c")).toBe(true); // evicts "a"
    expect(limiter.tryAcquire("a")).toBe(true);
    expect(limiter.tryAcquire("c")).toBe(false);
  });

  it("forgets everything on clear", () => {
    const limiter = new NoticeRateLimiter(1_000_000, () => 0);
    limiter.tryAcquire("U1");
    limiter.clear();
    expect(limiter.tryAcquire("U1")).toBe(true);
  });
});
