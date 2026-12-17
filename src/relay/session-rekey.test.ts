import { describe, expect, it } from "vitest";
import {
  decryptData,
  deriveKeyEncryptionKey,
  encryptData,
  generateSessionContentKey,
  generateSessionKeyPair,
  importPeerPublicKey,
  unwrapSessionContentKey,
  type SessionKeyPair,
} from "./relay-crypto.js";
import { revokeDroppedViewerKeys, rekeySessionsWithout, wipeKeyBytes, type RekeyableSession, type ViewerKeyState } from "./session-rekey.js";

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

describe("rekeySessionsWithout", () => {
  it("gives the staying viewers a new key and leaves read-only teammates unable to decrypt", async () => {
    const cli = await generateSessionKeyPair();
    const owner = await viewer(cli);
    const teammate = await viewer(cli);
    const oldKey = await generateSessionContentKey();
    const session: RekeyableSession = {
      sessionId: "s1",
      sck: oldKey,
      viewerKeys: new Map([
        ["owner-tab", owner.state],
        ["mate", teammate.state],
      ]),
    };

    const [result] = await rekeySessionsWithout([session], (_s, v) => v === "mate", () => {});
    if (!result) throw new Error("not rekeyed");
    expect([...result.keys.viewerKeys.keys()]).toEqual(["owner-tab"]);
    expect(result.messages).toEqual([expect.objectContaining({ type: "cli_wrapped_key", sessionId: "s1", viewerId: "owner-tab", salt: owner.state.salt })]);

    const message = result.messages[0];
    if (message?.type !== "cli_wrapped_key") throw new Error("no wrapped key");
    const ownerKey = await viewerUnwrap(cli, owner.own, message.wrappedKey, message.salt);
    const payload = await encryptData(Buffer.from("after"), result.keys.sck);
    expect((await decryptData(payload, ownerKey)).toString()).toBe("after");
    await expect(decryptData(payload, oldKey)).rejects.toThrow();

    wipeKeyBytes(result.previous);
    expect(result.previous.rawBytes.every((b) => b === 0)).toBe(true);
  });

  it("leaves sessions without a dropped viewer or without E2E alone", async () => {
    const cli = await generateSessionKeyPair();
    const owner = await viewer(cli);
    const sessions: RekeyableSession[] = [
      { sessionId: "a", sck: await generateSessionContentKey(), viewerKeys: new Map([["owner-tab", owner.state]]) },
      { sessionId: "b", sck: null, viewerKeys: new Map([["mate", owner.state]]) },
    ];
    expect(await rekeySessionsWithout(sessions, (_s, v) => v === "mate", () => {})).toEqual([]);
  });

  it("installs the new key in the session record, wipes the old one and sends it to the viewers that stay", async () => {
    const cli = await generateSessionKeyPair();
    const owner = await viewer(cli);
    const teammate = await viewer(cli);
    const oldKey = await generateSessionContentKey();
    const session: RekeyableSession = { sessionId: "s1", sck: oldKey, viewerKeys: new Map([["owner-tab", owner.state], ["mate", teammate.state]]) };
    const sent: unknown[] = [];
    await revokeDroppedViewerKeys([session], (_s, v) => v === "mate", (m) => sent.push(m), () => {});
    expect(session.sck).not.toBe(oldKey);
    expect([...session.viewerKeys.keys()]).toEqual(["owner-tab"]);
    expect(oldKey.rawBytes.every((b) => b === 0)).toBe(true);
    expect(sent).toEqual([expect.objectContaining({ viewerId: "owner-tab" })]);
  });
});
