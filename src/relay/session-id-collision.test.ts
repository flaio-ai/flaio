// Two people in one org both run Flaio. Session ids are registered on the
// relay, which keys sessions across all users, so they must differ between
// Flaio processes, and a refused registration must not be retried.

import { describe, expect, it, vi } from "vitest";
import { RelayClient } from "./relay-client.js";
import { RelayToCliMsgSchema } from "./relay-message-schemas.js";

describe("session ids across Flaio processes", () => {
  it("the first session of two separate processes gets different ids", async () => {
    vi.resetModules();
    const a = await import("../agents/agent-session.js");
    vi.resetModules();
    const b = await import("../agents/agent-session.js");
    expect(a.SESSION_PROCESS_TAG).toMatch(/^[0-9a-f]{6}$/);
    expect(b.SESSION_PROCESS_TAG).toMatch(/^[0-9a-f]{6}$/);
    expect(a.SESSION_PROCESS_TAG).not.toBe(b.SESSION_PROCESS_TAG);
    expect(`session-1-${a.SESSION_PROCESS_TAG}`).not.toBe(`session-1-${b.SESSION_PROCESS_TAG}`);
  });
});

describe("relay_session_register_refused", () => {
  it("is a valid relay message", () => {
    const msg = { type: "relay_session_register_refused", sessionId: "session-1", reason: "session_id_in_use" };
    expect(RelayToCliMsgSchema.safeParse(msg).success).toBe(true);
    expect(RelayToCliMsgSchema.safeParse({ ...msg, reason: "other" }).success).toBe(false);
  });

  it("keeps the session local: it is not registered again", () => {
    type Internals = {
      refusedSessions: Set<string>;
      registeredLineage: Map<string, string>;
      send: (m: unknown) => void;
      handleRegisterRefused(id: string): void;
      registerSession(id: string): void;
    };
    const sent: unknown[] = [];
    const fake = {
      refusedSessions: new Set<string>(),
      registeredLineage: new Map([["session-1", "k"]]),
      send: (m: unknown) => sent.push(m),
    } as unknown as Internals;
    const proto = RelayClient.prototype as unknown as Internals;

    proto.handleRegisterRefused.call(fake, "session-1");
    proto.registerSession.call(fake, "session-1");

    expect(fake.refusedSessions.has("session-1")).toBe(true);
    expect(fake.registeredLineage.has("session-1")).toBe(false);
    expect(sent).toEqual([]);
  });
});
