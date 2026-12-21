import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const snapshots = new Map<string, () => string>();
const encryptDelays = { snapshot: 0 };

vi.mock("./relay-crypto.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./relay-crypto.js")>()),
  encryptData: async (plaintext: Buffer) => {
    const text = plaintext.toString("utf-8");
    await new Promise((resolve) => setTimeout(resolve, text.startsWith("\x1bc") ? encryptDelays.snapshot : 0));
    return text;
  },
}));

vi.mock("../store/app-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/app-store.js")>()),
  getSessionInstance: (id: string) => {
    const snapshot = snapshots.get(id);
    return snapshot ? { getReplaySnapshot: snapshot } : null;
  },
}));

const savedHome = process.env.HOME;
let home: string;

beforeAll(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-replay-snapshot-"));
  process.env.HOME = home;
});

afterAll(() => {
  process.env.HOME = savedHome;
  fs.rmSync(home, { recursive: true, force: true });
});

interface SentChunk {
  type: string;
  data: string;
  seq: number;
}

interface Tracked {
  sessionId: string;
  sck: unknown;
  encryptSeq: number;
}

interface ClientInternals {
  replayBuffer: { push: (sessionId: string, data: string) => void };
  send: (msg: SentChunk) => void;
  sendEncryptedReplay: (tracked: Tracked) => Promise<void>;
  sendPtyData: (tracked: Tracked, data: string) => Promise<void>;
}

async function client(): Promise<{ internals: ClientInternals; sent: SentChunk[] }> {
  const { RelayClient } = await import("./relay-client.js");
  const internals = new RelayClient() as unknown as ClientInternals;
  const sent: SentChunk[] = [];
  internals.send = (msg) => {
    sent.push(msg);
  };
  return { internals, sent };
}

async function trackedWithKey(internals: ClientInternals, sessionId: string): Promise<Tracked> {
  const { createPtyOutbox } = await import("./encrypted-outbox.js");
  const tracked = { sessionId, sck: {} as never, encryptSeq: 0, outbox: null as unknown };
  tracked.outbox = createPtyOutbox(
    () => tracked,
    (msg) => internals.send(msg),
    () => {},
  );
  return tracked;
}

describe("RelayClient replay", () => {
  it("replays the session's terminal snapshot instead of the raw output tail", async () => {
    snapshots.set("live", () => "\x1bc" + "row\r\n".repeat(10_000));
    const { internals, sent } = await client();
    internals.replayBuffer.push("live", "raw tail");
    const tracked = await trackedWithKey(internals, "live");

    await internals.sendEncryptedReplay(tracked);

    expect(sent.map((m) => m.data).join("")).toBe("\x1bc" + "row\r\n".repeat(10_000));
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.map((m) => m.seq)).toEqual(sent.map((_, i) => i));
  });

  it("delivers live output that arrives during the replay after the whole snapshot", async () => {
    snapshots.set("busy", () => "\x1bcscreen");
    encryptDelays.snapshot = 20;
    const { internals, sent } = await client();
    const tracked = await trackedWithKey(internals, "busy");

    const replay = internals.sendEncryptedReplay(tracked);
    const live = internals.sendPtyData(tracked, "spinner");
    await Promise.all([replay, live]);
    encryptDelays.snapshot = 0;

    expect(sent.map((m) => m.data)).toEqual(["\x1bcscreen", "spinner"]);
  });

  it("falls back to the raw output when the snapshot fails", async () => {
    snapshots.set("broken", () => {
      throw new Error("serialize failed");
    });
    const { internals, sent } = await client();
    internals.replayBuffer.push("broken", "raw tail");
    await internals.sendEncryptedReplay(await trackedWithKey(internals, "broken"));
    expect(sent.map((m) => m.data)).toEqual(["raw tail"]);
  });

  it("falls back to the raw output when the session is gone", async () => {
    const { internals, sent } = await client();
    internals.replayBuffer.push("gone", "raw tail");
    await internals.sendEncryptedReplay(await trackedWithKey(internals, "gone"));
    expect(sent.map((m) => m.data)).toEqual(["raw tail"]);
  });
});
