import { describe, expect, it } from "vitest";
import { mayShareKeyWith, ViewerAccess, withoutReadonlyViewer, withReadonlyViewer } from "./viewer-access.js";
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

describe("read-only viewer helpers", () => {
  it("adds a viewer without changing the input map", () => {
    const empty = new Map<string, ReadonlySet<string>>();
    const one = withReadonlyViewer(empty, "s1", "v1");
    const two = withReadonlyViewer(one, "s1", "v2");
    expect([...(two.get("s1") ?? [])]).toEqual(["v1", "v2"]);
    expect(empty.size).toBe(0);
    expect([...(one.get("s1") ?? [])]).toEqual(["v1"]);
  });

  it("removes a viewer and drops a session left empty; unknown sessions are a no-op", () => {
    const viewers = withReadonlyViewer(withReadonlyViewer(new Map(), "s1", "v1"), "s1", "v2");
    expect([...(withoutReadonlyViewer(viewers, "s1", "v1").get("s1") ?? [])]).toEqual(["v2"]);
    expect(withoutReadonlyViewer(withoutReadonlyViewer(viewers, "s1", "v1"), "s1", "v2").has("s1")).toBe(false);
    expect(withoutReadonlyViewer(viewers, "nope", "v1")).toBe(viewers);
  });
});

describe("mayShareKeyWith", () => {
  it("withholds the E2E key from a read-only teammate when the owner does not share terminals", () => {
    expect(mayShareKeyWith(true, false)).toBe(false);
    expect(mayShareKeyWith(true, true)).toBe(true);
    expect(mayShareKeyWith(undefined, false)).toBe(true);
    expect(mayShareKeyWith(false, false)).toBe(true);
  });
});
