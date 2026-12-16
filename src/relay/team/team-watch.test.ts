import { afterEach, describe, expect, it, vi } from "vitest";
import { encryptData, generateSessionContentKey } from "../relay-crypto.js";
import { bySeq, DECRYPT_QUEUE_LIMIT, KEY_WAIT_CHUNK_LIMIT, WatchCrypto } from "./team-watch.js";
import { TeamAnswers, ANSWER_TIMEOUT_MS } from "./team-answers.js";
import { buildNeedsYou } from "./needs-you.js";
import { attention, must, teamSession } from "./team-fixtures.js";
import { resetTeamStore, teamStore } from "./team-store.js";

afterEach(() => {
  vi.useRealTimers();
  resetTeamStore();
});

describe("bySeq", () => {
  it("orders chunks by sequence without changing the input", () => {
    const chunks = [{ seq: 2, data: "b" }, { seq: 0, data: "a" }];
    expect(bySeq(chunks).map((c) => c.data)).toEqual(["a", "b"]);
    expect(chunks[0]?.seq).toBe(2);
    expect(bySeq([])).toEqual([]);
  });
});

describe("WatchCrypto", () => {
  it("holds chunks until the key arrives, dropping the oldest past the limit", () => {
    const crypto = new WatchCrypto();
    const drops = Array.from({ length: KEY_WAIT_CHUNK_LIMIT + 2 }, (_, i) => crypto.holdEarly({ seq: i, data: String(i) }));
    expect(drops.filter(Boolean)).toHaveLength(2);
    const early = crypto.takeEarly();
    expect(early).toHaveLength(KEY_WAIT_CHUNK_LIMIT);
    expect(early[0]?.data).toBe("2");
    expect(crypto.takeEarly()).toEqual([]);
  });

  it("refuses to unwrap without a key exchange", async () => {
    await expect(new WatchCrypto().unwrap("w", "s")).rejects.toThrow("no key exchange in progress");
  });

  it("decrypts queued chunks in order once the key is set", async () => {
    const crypto = new WatchCrypto();
    const sck = await generateSessionContentKey();
    crypto.acceptKey(sck);
    const written: string[] = [];
    const target = { isCurrent: () => true, write: (t: string) => written.push(t), log: () => {} };
    expect(crypto.enqueue(await encryptData(Buffer.from("one "), sck), target)).toBe(true);
    expect(crypto.enqueue(await encryptData(Buffer.from("two"), sck), target)).toBe(true);
    await vi.waitFor(() => expect(written.join("")).toBe("one two"));
  });

  it("logs a chunk that does not decrypt and refuses chunks past the queue limit", async () => {
    const crypto = new WatchCrypto();
    crypto.acceptKey(await generateSessionContentKey());
    const logs: string[] = [];
    const target = { isCurrent: () => true, write: () => {}, log: (line: string) => logs.push(line) };
    const accepted = Array.from({ length: DECRYPT_QUEUE_LIMIT + 1 }, () => crypto.enqueue("not-encrypted", target));
    expect(accepted.at(-1)).toBe(false);
    await vi.waitFor(() => expect(logs.length).toBe(DECRYPT_QUEUE_LIMIT));
    expect(logs[0]).toMatch(/^team: decrypt failed: /);
  });
});

describe("TeamAnswers", () => {
  const item = () =>
    must(buildNeedsYou({ local: [], team: [teamSession("t1", { attention: [attention("r1")] })], myUid: "u-me" })[0]);

  it("fails at once when not connected", () => {
    const sent: unknown[] = [];
    const answers = new TeamAnswers({ send: (m) => sent.push(m), connected: () => false, now: () => 1 });
    answers.send(item(), { type: "text", text: "yes" });
    expect(sent).toEqual([]);
    expect(teamStore.getState().pending[item().key]).toEqual({ state: "failed", error: "not connected to the relay" });
  });

  it("times out without a reply, and a late reply no longer records it", () => {
    vi.useFakeTimers();
    const answers = new TeamAnswers({ send: () => {}, connected: () => true, now: () => 1 });
    answers.send(item(), { type: "text", text: "yes" });
    expect(teamStore.getState().pending[item().key]).toEqual({ state: "sending" });
    vi.advanceTimersByTime(ANSWER_TIMEOUT_MS);
    expect(teamStore.getState().pending[item().key]).toEqual({ state: "failed", error: "no reply from the relay" });
    answers.onResult({ sessionId: "t1", requestId: "r1", ok: true });
    expect(teamStore.getState().answered).toEqual([]);
  });

  it("records a confirmed answer as answered by you", () => {
    const answers = new TeamAnswers({ send: () => {}, connected: () => true, now: () => 42 });
    answers.send(item(), { type: "text", text: "yes" });
    answers.onResult({ sessionId: "t1", requestId: "r1", ok: true });
    expect(teamStore.getState().pending).toEqual({});
    expect(teamStore.getState().answered).toEqual([expect.objectContaining({ answer: "yes", by: "you", at: 42 })]);
    answers.clear();
  });
});
