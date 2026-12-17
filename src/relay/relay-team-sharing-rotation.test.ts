// resendTeamSharing: turning terminal sharing off rotates the E2E keys away
// from read-only viewers, and the owner's tabs get the replay again under the
// new key once they have had time to unwrap it.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const revoke = vi.fn(async () => {});
vi.mock("./session-rekey.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-rekey.js")>()),
  revokeDroppedViewerKeys: revoke,
}));

const savedHome = process.env.HOME;
let home: string;

beforeAll(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-sharing-rotation-"));
  process.env.HOME = home;
});

afterAll(() => {
  process.env.HOME = savedHome;
  fs.rmSync(home, { recursive: true, force: true });
});

beforeEach(() => revoke.mockClear());

interface ClientInternals {
  trackedSessions: Map<string, { sessionId: string }>;
  sendEncryptedReplay: (tracked: { sessionId: string }) => Promise<void>;
}

async function setup(shareTerminalWithTeam: boolean) {
  const { settingsStore } = await import("../store/settings-store.js");
  const { RelayClient } = await import("./relay-client.js");
  settingsStore.getState().updateRelay({ shareTerminalWithTeam });
  const client = new RelayClient();
  const internals = client as unknown as ClientInternals;
  const tracked = { sessionId: "s1" };
  internals.trackedSessions.set("s1", tracked);
  return { client, internals, tracked };
}

describe("RelayClient.resendTeamSharing", () => {
  it("rotates the keys of the tracked sessions when terminals are no longer shared", async () => {
    const { client, tracked } = await setup(false);
    client.resendTeamSharing();
    expect(revoke).toHaveBeenCalledTimes(1);
    const [sessions, , opts] = revoke.mock.calls[0] as unknown as [unknown[], unknown, { onRotated?: unknown }];
    expect(sessions).toEqual([tracked]);
    expect(typeof opts.onRotated).toBe("function");
  });

  it("does not rotate while terminals are shared", async () => {
    const { client } = await setup(true);
    client.resendTeamSharing();
    expect(revoke).not.toHaveBeenCalled();
  });

  it("after a rotation, resends the replay buffer under the new key once the owner's tabs had time to unwrap it", async () => {
    vi.useFakeTimers();
    try {
      const { client, internals, tracked } = await setup(false);
      const replay = vi.spyOn(internals, "sendEncryptedReplay").mockResolvedValue();
      client.resendTeamSharing();
      const [, , opts] = revoke.mock.calls[0] as unknown as [unknown, unknown, { onRotated: (t: unknown) => void }];
      opts.onRotated(tracked);
      expect(replay).not.toHaveBeenCalled();
      vi.advanceTimersByTime(2_000);
      expect(replay).toHaveBeenCalledWith(tracked);
    } finally {
      vi.useRealTimers();
    }
  });
});
