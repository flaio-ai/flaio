import { describe, expect, it, vi } from "vitest";
import { createEncryptedOutbox } from "./encrypted-outbox.js";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("createEncryptedOutbox", () => {
  it("delivers in enqueue order even when an earlier batch encrypts slower", async () => {
    const delivered: string[] = [];
    const deliver = (data: string) => delivered.push(data);
    const outbox = createEncryptedOutbox({
      encrypt: async (text) => {
        await delay(text.startsWith("snapshot") ? 20 : 0);
        return `enc(${text})`;
      },
      onError: () => {},
    });

    const replay = outbox.enqueue(["snapshot-1", "snapshot-2"], deliver);
    const live = outbox.enqueue(["live"], deliver);
    await Promise.all([replay, live]);

    expect(delivered).toEqual(["enc(snapshot-1)", "enc(snapshot-2)", "enc(live)"]);
  });

  it("delivers each batch through its own channel", async () => {
    const live: string[] = [];
    const replay: string[] = [];
    const outbox = createEncryptedOutbox({ encrypt: async (text: string) => text, onError: () => {} });
    await Promise.all([
      outbox.enqueue(["a"], (data) => live.push(data)),
      outbox.enqueue(["b", "c"], (data) => replay.push(data)),
    ]);
    expect(live).toEqual(["a"]);
    expect(replay).toEqual(["b", "c"]);
  });

  it("drops a batch that fails to encrypt and keeps delivering the next ones", async () => {
    const delivered: string[] = [];
    const deliver = (data: string) => delivered.push(data);
    const onError = vi.fn();
    const outbox = createEncryptedOutbox({
      encrypt: async (text: string) => {
        if (text === "bad") throw new Error("no key");
        return text;
      },
      onError,
    });

    await Promise.all([outbox.enqueue(["ok-1", "bad"], deliver), outbox.enqueue(["ok-2"], deliver)]);

    expect(delivered).toEqual(["ok-2"]);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("keeps going after a delivery throws", async () => {
    const delivered: string[] = [];
    const onError = vi.fn();
    const outbox = createEncryptedOutbox({ encrypt: async (text: string) => text, onError });
    const deliver = (data: string) => {
      if (data === "boom") throw new Error("socket closed");
      delivered.push(data);
    };

    await outbox.enqueue(["boom"], deliver);
    await outbox.enqueue(["after"], deliver);

    expect(delivered).toEqual(["after"]);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("keeps going when the error reporter itself throws", async () => {
    const delivered: string[] = [];
    const outbox = createEncryptedOutbox({
      encrypt: async (text: string) => {
        if (text === "bad") throw new Error("no key");
        return text;
      },
      onError: () => {
        throw new Error("logger broke");
      },
    });

    await expect(outbox.enqueue(["bad"], (data) => delivered.push(data))).resolves.toBeUndefined();
    await outbox.enqueue(["after"], (data) => delivered.push(data));

    expect(delivered).toEqual(["after"]);
  });
});
