import { describe, expect, it } from "vitest";
import {
  decryptData,
  deriveKeyEncryptionKey,
  encryptData,
  generateSessionContentKey,
  generateSessionKeyPair,
  importPeerPublicKey,
  unwrapSessionContentKey,
  wrapSessionContentKey,
  type SessionContentKey,
  type SessionKeyPair,
} from "./relay-crypto.js";
import { recordViewerKey, revokeDroppedViewerKeys, rotateSessionKey, wrapForCurrentKey, type RekeyableSession, type ViewerKeyState } from "./session-rekey.js";
import type { CliToRelayMsg } from "./relay-protocol.js";

/** The CLI's side of a key exchange with one viewer, and the viewer's own key pair. */
async function viewer(cli: SessionKeyPair): Promise<{ state: ViewerKeyState; own: SessionKeyPair }> {
  const own = await generateSessionKeyPair();
  const { kek, salt } = await deriveKeyEncryptionKey(cli.privateKey, await importPeerPublicKey(own.publicKeyBase64), cli.publicKeyBase64, own.publicKeyBase64);
  return { state: { kek, salt, keyDelivered: true }, own };
}

/** What a viewer does with cli_wrapped_key. */
async function viewerUnwrap(cli: SessionKeyPair, own: SessionKeyPair, wrappedKey: string, salt: string) {
  const { kek } = await deriveKeyEncryptionKey(own.privateKey, await importPeerPublicKey(cli.publicKeyBase64), own.publicKeyBase64, cli.publicKeyBase64, salt);
  return unwrapSessionContentKey(wrappedKey, kek);
}


function session(sck: SessionContentKey | null, viewers: Array<[string, ViewerKeyState]>, keyGivenToReadonly = false): RekeyableSession {
  return { sessionId: "s1", sck, viewerKeys: new Map(viewers), keyGivenToReadonly };
}

const isMate = (_s: string, v: string) => v === "mate";

describe("rotateSessionKey", () => {
  it("gives the staying viewers a new key and leaves read-only teammates unable to decrypt", async () => {
    const cli = await generateSessionKeyPair();
    const owner = await viewer(cli);
    const teammate = await viewer(cli);
    const oldKey = await generateSessionContentKey();
    const s = session(oldKey, [["owner-tab", owner.state], ["mate", teammate.state]]);

    const messages = (await rotateSessionKey(s, isMate)) ?? [];
    expect([...s.viewerKeys.keys()]).toEqual(["owner-tab"]);
    expect(messages).toEqual([expect.objectContaining({ type: "cli_wrapped_key", sessionId: "s1", viewerId: "owner-tab", salt: owner.state.salt })]);

    const message = messages[0];
    if (message?.type !== "cli_wrapped_key" || !s.sck) throw new Error("no wrapped key");
    const ownerKey = await viewerUnwrap(cli, owner.own, message.wrappedKey, message.salt);
    const payload = await encryptData(Buffer.from("after"), s.sck);
    expect((await decryptData(payload, ownerKey)).toString()).toBe("after");
        expect(oldKey.rawBytes.every((b) => b === 0)).toBe(true);
  });

  it("keeps an owner tab whose key exchange finishes while the keys are being wrapped", async () => {
    const cli = await generateSessionKeyPair();
    const owner = await viewer(cli);
    const lateOwner = await viewer(cli);
    const teammate = await viewer(cli);
    const s = session(await generateSessionContentKey(), [["owner-tab", owner.state], ["mate", teammate.state]]);
    const wrap = async (sck: SessionContentKey, kek: CryptoKey) => {
      // handleViewerPublicKey of another owner tab completes during the wraps
      s.viewerKeys.set("owner-tab-2", lateOwner.state);
      return wrapSessionContentKey(sck, kek);
    };
    await rotateSessionKey(s, isMate, { wrap });
    expect([...s.viewerKeys.keys()].sort()).toEqual(["owner-tab", "owner-tab-2"]);
  });
});

describe("overlapping rotations", () => {
  it("drops the wrapped keys of a rotation another one overtook, and sends only the current key", async () => {
    const cli = await generateSessionKeyPair();
    const owner = await viewer(cli);
    const teammate = await viewer(cli);
    const s = session(await generateSessionContentKey(), [["owner-tab", owner.state], ["mate", teammate.state]], true);
    const sent: CliToRelayMsg[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    const wrap = async (sck: SessionContentKey, kek: CryptoKey) => {
      calls += 1;
      if (calls === 1) await gate; // the first rotation's wrap is slow
      return wrapSessionContentKey(sck, kek);
    };
    const first = revokeDroppedViewerKeys([s], isMate, { send: (m) => sent.push(m), log: () => {}, wrap });
    await new Promise((r) => setTimeout(r, 10));
    // A second rotation (sharing turned off again) runs while the first is still wrapping.
    Object.assign(s, { keyGivenToReadonly: true });
    await revokeDroppedViewerKeys([s], isMate, { send: (m) => sent.push(m), log: () => {}, wrap });
    release();
    await first;
    expect(sent).toHaveLength(1);
    const message = sent[0];
    if (message?.type !== "cli_wrapped_key" || !s.sck) throw new Error("no wrapped key");
    const ownerKey = await viewerUnwrap(cli, owner.own, message.wrappedKey, message.salt);
    const payload = await encryptData(Buffer.from("current"), s.sck);
    expect((await decryptData(payload, ownerKey)).toString()).toBe("current");
  });
});

describe("wrapForCurrentKey", () => {
  it("wraps again when a rotation replaced the key during the wrap", async () => {
    const cli = await generateSessionKeyPair();
    const owner = await viewer(cli);
    const oldKey = await generateSessionContentKey();
    const newKey = await generateSessionContentKey();
    const s = session(oldKey, []);
    const used: SessionContentKey[] = [];
    const wrap = async (sck: SessionContentKey, kek: CryptoKey) => {
      used.push(sck);
      if (used.length === 1) s.sck = newKey; // the rotation swaps the key mid-wrap
      return wrapSessionContentKey(sck, kek);
    };
    const wrapped = await wrapForCurrentKey(s, owner.state.kek, wrap);
    expect(used).toEqual([oldKey, newKey]);
    if (!wrapped) throw new Error("not wrapped");
    const got = await viewerUnwrap(cli, owner.own, wrapped, owner.state.salt);
    const payload = await encryptData(Buffer.from("x"), newKey);
    expect((await decryptData(payload, got)).toString()).toBe("x");
  });
});

describe("revokeDroppedViewerKeys", () => {
  const noop = () => {};

  it("installs the new key, sends it to the viewers that stay, then calls onRotated", async () => {
    const cli = await generateSessionKeyPair();
    const owner = await viewer(cli);
    const teammate = await viewer(cli);
    const oldKey = await generateSessionContentKey();
    const s = session(oldKey, [["owner-tab", owner.state], ["mate", teammate.state]]);
    const events: string[] = [];
    await revokeDroppedViewerKeys([s], isMate, {
      send: (m: CliToRelayMsg) => events.push(`send:${"viewerId" in m ? m.viewerId : ""}`),
      log: noop,
      onRotated: () => events.push("rotated"),
    });
    expect(s.sck).not.toBe(oldKey);
    expect(events).toEqual(["send:owner-tab", "rotated"]);
  });

  it("rotates when a read-only viewer ever had the key, even after it left", async () => {
    const cli = await generateSessionKeyPair();
    const owner = await viewer(cli);
    const oldKey = await generateSessionContentKey();
    // The teammate left (or was cleared on reconnect): only the owner is in the map now.
    const s = session(oldKey, [["owner-tab", owner.state]], true);
    await revokeDroppedViewerKeys([s], isMate, { send: noop, log: noop });
    expect(s.sck).not.toBe(oldKey);
    expect(s.keyGivenToReadonly).toBe(false);
  });

  it("leaves sessions alone without a dropped viewer, without a read-only key holder, or without E2E", async () => {
    const cli = await generateSessionKeyPair();
    const owner = await viewer(cli);
    const key = await generateSessionContentKey();
    const a = session(key, [["owner-tab", owner.state]]);
    const b = { ...session(null, [["mate", owner.state]], true), sessionId: "b" };
    const sent: unknown[] = [];
    await revokeDroppedViewerKeys([a, b], isMate, { send: (m) => sent.push(m), log: noop });
    expect(a.sck).toBe(key);
    expect(sent).toEqual([]);
  });
});

describe("recordViewerKey", () => {
  it("marks the session when a read-only viewer gets the key, so turning sharing off rotates it", async () => {
    const cli = await generateSessionKeyPair();
    const mate = await viewer(cli);
    const owner = await viewer(cli);
    const s = session(await generateSessionContentKey(), []);
    recordViewerKey(s, "owner-tab", owner.state, false);
    expect(s.keyGivenToReadonly).toBe(false);
    recordViewerKey(s, "mate", mate.state, true);
    s.viewerKeys.delete("mate"); // the teammate left
    expect(s.keyGivenToReadonly).toBe(true);
  });
});
