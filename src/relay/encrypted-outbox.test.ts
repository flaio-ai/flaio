import { describe, expect, it, vi } from "vitest";
import { createEncryptedOutbox } from "./encrypted-outbox.js";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("createEncryptedOutbox", () => {
  it("delivers in enqueue order even when an earlier batch encrypts slower", async () => {
    const delivered: string[] = [];
    const outbox = createEncryptedOutbox({
      encrypt: async (text) => {
        await delay(text.startsWith("snapshot") ? 20 : 0);
        return `enc(${text})`;
      },
      deliver: (data) => delivered.push(data),
      onError: () => {},
    });

    const replay = outbox.enqueue(["snapshot-1", "snapshot-2"]);
    const live = outbox.enqueue(["live"]);
    await Promise.all([replay, live]);

    expect(delivered).toEqual(["enc(snapshot-1)", "enc(snapshot-2)", "enc(live)"]);
  });

  it("drops a batch that fails to encrypt and keeps delivering the next ones", async () => {
    const delivered: string[] = [];
    const onError = vi.fn();
    const outbox = createEncryptedOutbox({
      encrypt: async (text) => {
        if (text === "bad") throw new Error("no key");
        return text;
      },
      deliver: (data) => delivered.push(data),
      onError,
    });

    await Promise.all([outbox.enqueue(["ok-1", "bad"]), outbox.enqueue(["ok-2"])]);

    expect(delivered).toEqual(["ok-2"]);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("keeps going after a delivery throws", async () => {
    const delivered: string[] = [];
    const onError = vi.fn();
    const outbox = createEncryptedOutbox({
      encrypt: async (text) => text,
      deliver: (data) => {
        if (data === "boom") throw new Error("socket closed");
        delivered.push(data);
      },
      onError,
    });

    await outbox.enqueue(["boom"]);
    await outbox.enqueue(["after"]);

    expect(delivered).toEqual(["after"]);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
