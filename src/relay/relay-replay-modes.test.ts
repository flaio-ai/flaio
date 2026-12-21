import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ReplayModes } from "../terminal/mode-preamble.js";

const sessionModes = new Map<string, ReplayModes>();

vi.mock("./relay-crypto.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./relay-crypto.js")>()),
  encryptData: async (plaintext: Buffer) => plaintext.toString("utf-8"),
}));

vi.mock("../store/app-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/app-store.js")>()),
  getSessionInstance: (id: string) => {
    const modes = sessionModes.get(id);
    return modes ? { getReplayModes: () => modes } : null;
  },
}));

const savedHome = process.env.HOME;
let home: string;

beforeAll(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-replay-modes-"));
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

interface ClientInternals {
  replayBuffer: { push: (sessionId: string, data: string) => void };
  send: (msg: SentChunk) => void;
  sendEncryptedReplay: (tracked: { sessionId: string; sck: unknown; encryptSeq: number }) => Promise<void>;
}

async function replayOf(sessionId: string, chunks: string[]): Promise<SentChunk[]> {
  const { RelayClient } = await import("./relay-client.js");
  const internals = new RelayClient() as unknown as ClientInternals;
  const sent: SentChunk[] = [];
  internals.send = (msg) => {
    sent.push(msg);
  };
  chunks.forEach((chunk) => internals.replayBuffer.push(sessionId, chunk));
  await internals.sendEncryptedReplay({ sessionId, sck: {}, encryptSeq: 0 });
  return sent;
}

describe("RelayClient replay", () => {
  it("sends the session's terminal modes before the buffered output", async () => {
    sessionModes.set("full-screen", {
      alternateScreen: true,
      mouseTrackingMode: "vt200",
      sgrMouse: true,
      applicationCursorKeys: false,
      applicationKeypad: false,
      bracketedPaste: false,
      sendFocus: false,
      cursorVisible: true,
    });
    const sent = await replayOf("full-screen", ["frame-1", "frame-2"]);
    expect(sent.map((m) => m.data)).toEqual(["\x1b[?1049h\x1b[?1000h\x1b[?1006h", "frame-1", "frame-2"]);
    expect(sent.map((m) => m.seq)).toEqual([0, 1, 2]);
    expect(sent.every((m) => m.type === "cli_encrypted_pty_data")).toBe(true);
  });

  it("replays the output alone when the session is no longer running", async () => {
    const sent = await replayOf("gone", ["frame-1"]);
    expect(sent.map((m) => m.data)).toEqual(["frame-1"]);
  });
});
