import { describe, expect, it } from "vitest";
import { ViewerAccess } from "./viewer-access.js";
import { RelayToCliMsgSchema } from "./relay-message-schemas.js";

describe("ViewerAccess", () => {
  it("lets the owner's viewers type and refuses a read-only teammate", () => {
    const access = new ViewerAccess();
    access.note("s1", "owner-tab", undefined);
    access.note("s1", "ana", true);
    expect(access.mayInput("s1", "owner-tab")).toBe(true);
    expect(access.mayInput("s1", "ana")).toBe(false);
    expect(access.readonlyCount("s1")).toBe(1);
    // read-only is per session
    expect(access.mayInput("s2", "ana")).toBe(true);
  });

  it("forgets a viewer that left, a session that ended, and everything on disconnect", () => {
    const access = new ViewerAccess();
    access.note("s1", "ana", true);
    access.leave("s1", "ana");
    expect(access.mayInput("s1", "ana")).toBe(true);
    access.note("s1", "ana", true);
    access.forgetSession("s1");
    expect(access.readonlyCount("s1")).toBe(0);
    access.note("s2", "ben", true);
    access.clear();
    expect(access.isReadonly("s2", "ben")).toBe(false);
  });

  it("a key offer flagged read-only marks the viewer too", () => {
    const access = new ViewerAccess();
    access.note("s1", "ana", false);
    expect(access.mayInput("s1", "ana")).toBe(true);
    access.note("s1", "ana", true);
    expect(access.mayInput("s1", "ana")).toBe(false);
  });

  it("the relay schemas keep the readonly flag (zod would strip it otherwise)", () => {
    const joined = RelayToCliMsgSchema.parse({ type: "relay_viewer_joined", sessionId: "s1", viewerId: "v", readonly: true });
    expect(joined).toMatchObject({ readonly: true });
    const key = RelayToCliMsgSchema.parse({ type: "relay_viewer_public_key", sessionId: "s1", viewerId: "v", publicKey: "k", readonly: true });
    expect(key).toMatchObject({ readonly: true });
    expect(RelayToCliMsgSchema.safeParse({ type: "relay_viewer_joined", sessionId: "s1", viewerId: "v" }).success).toBe(true);
    expect(RelayToCliMsgSchema.safeParse({ type: "relay_viewer_joined", sessionId: "s1", viewerId: "v", readonly: "yes" }).success).toBe(false);
  });
});
