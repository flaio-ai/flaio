import { EventEmitter } from "node:events";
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

class FakeSession extends EventEmitter {
  readonly status = "running";
  readonly detailedStatus = undefined;
  readonly currentTool = undefined;
  readonly openAttention = [];
  readonly answerAttention = async () => ({ ok: true });

  constructor(private readonly id: string) {
    super();
  }

  onRawData(listener: (data: string) => void): () => void {
    this.on("raw_data", listener);
    return () => this.removeListener("raw_data", listener);
  }

  getReplaySnapshot(): string {
    const snapshot = snapshots.get(this.id);
    if (!snapshot) throw new Error("no snapshot");
    return snapshot();
  }
}

const sessions = new Map<string, FakeSession>();

vi.mock("../store/app-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/app-store.js")>()),
  getSessionInstance: (id: string) => sessions.get(id) ?? null,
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

interface SentMessage {
  type: string;
  data: string;
  seq: number;
}

interface Tracked {
  sessionId: string;
  sck: unknown;
}

interface ClientInternals {
  ws: { readyState: number; bufferedAmount: number; send: (raw: string) => void } | null;
  replayBuffer: { push: (sessionId: string, data: string) => void };
  sendEncryptedReplay: (tracked: Tracked) => Promise<void>;
  trackSession: (sessionId: string) => Promise<void>;
  trackedSessions: Map<string, Tracked>;
}

async function connectedClient(bufferedAmount = 0): Promise<{ internals: ClientInternals; sent: SentMessage[] }> {
  const { RelayClient } = await import("./relay-client.js");
  const internals = new RelayClient() as unknown as ClientInternals;
  const sent: SentMessage[] = [];
  internals.ws = {
    readyState: 1,
    bufferedAmount,
    send: (raw) => {
      const msg = JSON.parse(raw) as SentMessage;
      if (msg.type === "cli_encrypted_pty_data") sent.push(msg);
    },
  };
  return { internals, sent };
}

async function track(internals: ClientInternals, sessionId: string): Promise<{ session: FakeSession; tracked: Tracked }> {
  const session = new FakeSession(sessionId);
  sessions.set(sessionId, session);
  await internals.trackSession(sessionId);
  const tracked = internals.trackedSessions.get(sessionId);
  if (!tracked) throw new Error("session was not tracked");
  return { session, tracked };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("RelayClient replay", () => {
  it("replays the session's terminal snapshot in ordered chunks instead of the raw output tail", async () => {
    snapshots.set("live", () => "\x1bc" + "row\r\n".repeat(10_000));
    const { internals, sent } = await connectedClient();
    const { session, tracked } = await track(internals, "live");
    session.emit("raw_data", "raw tail");
    await settle();
    sent.splice(0);

    await internals.sendEncryptedReplay(tracked);

    expect(sent.map((m) => m.data).join("")).toBe("\x1bc" + "row\r\n".repeat(10_000));
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.map((m) => m.seq)).toEqual(sent.map((_, i) => sent[0]!.seq + i));
  });

  it("sends one snapshot for viewers that join together", async () => {
    const snapshot = vi.fn(() => "\x1bcscreen");
    snapshots.set("joins", snapshot);
    const { internals, sent } = await connectedClient();
    const { tracked } = await track(internals, "joins");

    await Promise.all([internals.sendEncryptedReplay(tracked), internals.sendEncryptedReplay(tracked)]);

    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(sent.map((m) => m.data)).toEqual(["\x1bcscreen"]);
  });

  it("delivers live output produced while the snapshot encrypts after the whole snapshot", async () => {
    const { internals, sent } = await connectedClient();
    const pending: { session: FakeSession | null } = { session: null };
    snapshots.set("busy", () => {
      queueMicrotask(() => pending.session?.emit("raw_data", "spinner"));
      return "\x1bcscreen";
    });
    const { session, tracked } = await track(internals, "busy");
    pending.session = session;
    encryptDelays.snapshot = 20;

    await internals.sendEncryptedReplay(tracked);
    await settle();
    encryptDelays.snapshot = 0;

    expect(sent.map((m) => m.data)).toEqual(["\x1bcscreen", "spinner"]);
  });

  it("never drops replay chunks under backpressure, drops live output, and resyncs once the socket drains", async () => {
    snapshots.set("slow-link", () => "\x1bcscreen");
    const { internals, sent } = await connectedClient(512 * 1024);
    const { session, tracked } = await track(internals, "slow-link");

    session.emit("raw_data", "live while backed up");
    await internals.sendEncryptedReplay(tracked);
    await settle();

    expect(sent.map((m) => m.data)).toEqual(["\x1bcscreen"]);

    const socket = internals.ws;
    if (!socket) throw new Error("not connected");
    socket.bufferedAmount = 0;
    await vi.waitFor(() => expect(sent.map((m) => m.data)).toEqual(["\x1bcscreen", "\x1bcscreen"]), { timeout: 2_000 });
  });

  it("does not resync when no live output was dropped", async () => {
    snapshots.set("fast-link", () => "\x1bcscreen");
    const { internals, sent } = await connectedClient();
    const { session } = await track(internals, "fast-link");

    session.emit("raw_data", "live");
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(sent.map((m) => m.data)).toEqual(["live"]);
  });

  it("falls back to the raw output when the snapshot fails", async () => {
    snapshots.set("broken", () => {
      throw new Error("serialize failed");
    });
    const { internals, sent } = await connectedClient();
    const { tracked } = await track(internals, "broken");
    internals.replayBuffer.push("broken", "raw tail");

    await internals.sendEncryptedReplay(tracked);

    expect(sent.map((m) => m.data)).toEqual(["raw tail"]);
  });

  it("replays through the new tracking when a session is re-tracked within the coalesce window", async () => {
    snapshots.set("rejoined", () => "\x1bcscreen");
    const { internals, sent } = await connectedClient();
    const { tracked: before } = await track(internals, "rejoined");

    const stale = internals.sendEncryptedReplay(before);
    before.sck = null;
    internals.trackedSessions.delete("rejoined");
    const { tracked: after } = await track(internals, "rejoined");
    await Promise.all([stale, internals.sendEncryptedReplay(after)]);

    expect(sent.map((m) => m.data)).toEqual(["\x1bcscreen"]);
  });

  it("drops the replay quietly when the session loses its key before the snapshot is sent", async () => {
    snapshots.set("untracked", () => "\x1bcscreen");
    const { internals, sent } = await connectedClient();
    const { tracked } = await track(internals, "untracked");

    const replay = internals.sendEncryptedReplay(tracked);
    tracked.sck = null;
    await replay;

    expect(sent).toEqual([]);
  });
});
