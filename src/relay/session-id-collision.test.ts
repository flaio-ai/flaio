// Two people in one org both run Flaio. Session ids are registered on the
// relay, which keys sessions across all users, so they must differ between
// Flaio processes and be unguessable, and a refused registration is retried
// under a fresh random id.

import { describe, expect, it } from "vitest";
import { RelayClient } from "./relay-client.js";
import { RelayToCliMsgSchema } from "./relay-message-schemas.js";
import {
  freshRelaySessionId,
  MAX_SESSION_REKEYS,
  RelaySessionIds,
  toLocalSessionIds,
  toRelaySessionIds,
} from "./relay-session-ids.js";
import { LIVE_SESSION_LIMITS } from "../contracts/live-sessions.js";
import { newObservedSessionId } from "../daemon/observed-session-model.js";

describe("session ids are unguessable", () => {
  it("every session id carries its own 128 random bits, not a short per-process tag", async () => {
    const { newAgentSessionId } = await import("../agents/agent-session.js");
    const a = newAgentSessionId(1);
    const b = newAgentSessionId(2);
    expect(a).toMatch(/^session-1-[0-9a-f]{32}$/);
    expect(b).toMatch(/^session-2-[0-9a-f]{32}$/);
    // Knowing one id tells nothing about the next one.
    expect(b.slice(-32)).not.toBe(a.slice(-32));
    expect(a.length).toBeLessThanOrEqual(LIVE_SESSION_LIMITS.id);
  });

  it("observed sessions get 128 random bits too", () => {
    expect(newObservedSessionId()).toMatch(/^obs-[0-9a-f]{32}$/);
    expect(newObservedSessionId()).not.toBe(newObservedSessionId());
  });

  it("a fresh relay id is random and within the relay's id limit", () => {
    expect(freshRelaySessionId()).toMatch(/^session-[0-9a-f]{32}$/);
  });
});

describe("relay_session_register_refused", () => {
  it("is a valid relay message", () => {
    const msg = { type: "relay_session_register_refused", sessionId: "session-1", reason: "session_id_in_use" };
    expect(RelayToCliMsgSchema.safeParse(msg).success).toBe(true);
    expect(RelayToCliMsgSchema.safeParse({ ...msg, reason: "other" }).success).toBe(false);
  });

  type Internals = {
    refusedSessions: ReadonlySet<string>;
    registeredLineage: Map<string, string>;
    relaySessionIds: RelaySessionIds;
    registerSession: (id: string) => void;
    handleRegisterRefused(id: string): void;
  };

  function fakeClient() {
    const registered: string[] = [];
    let n = 0;
    const fake = {
      refusedSessions: new Set<string>(),
      registeredLineage: new Map([["session-1", "k"]]),
      relaySessionIds: new RelaySessionIds(() => `session-fresh${++n}`),
      registerSession: (id: string) => registered.push(id),
    } as unknown as Internals;
    const proto = RelayClient.prototype as unknown as Internals;
    return { fake, registered, refuse: (relayId: string) => proto.handleRegisterRefused.call(fake, fake.relaySessionIds.localIdOf(relayId)) };
  }

  it("registers the session again under a fresh id and keeps the local id", () => {
    const { fake, registered, refuse } = fakeClient();
    refuse("session-1");
    expect(registered).toEqual(["session-1"]);
    expect(fake.relaySessionIds.relayIdOf("session-1")).toBe("session-fresh1");
    expect(fake.relaySessionIds.localIdOf("session-fresh1")).toBe("session-1");
    expect(fake.registeredLineage.has("session-1")).toBe(false);
    expect(fake.refusedSessions.has("session-1")).toBe(false);
  });

  it("stays local after repeated refusals instead of looping", () => {
    const { fake, registered, refuse } = fakeClient();
    Array.from({ length: MAX_SESSION_REKEYS + 2 }).forEach(() => refuse(fake.relaySessionIds.relayIdOf("session-1")));
    expect(registered).toHaveLength(MAX_SESSION_REKEYS);
    expect(fake.refusedSessions.has("session-1")).toBe(true);
  });
});

describe("relay session id translation", () => {
  it("sends this CLI's messages under the relay id and hands incoming ones back with the local id", () => {
    const ids = new RelaySessionIds(() => "session-fresh");
    ids.reassign("session-1-abc");
    const out = toRelaySessionIds(
      { type: "cli_orchestrator_plan", sessionId: "session-1-abc", plan: { steps: [{ id: "s", childSessionId: "session-1-abc" }], updatedAt: 1 } },
      ids,
    );
    expect(out).toMatchObject({ sessionId: "session-fresh", plan: { steps: [{ childSessionId: "session-fresh" }] } });
    expect(toRelaySessionIds({ type: "cli_register_session", sessionId: "session-2", parentSessionId: "session-1-abc" }, ids)).toMatchObject({
      sessionId: "session-2",
      parentSessionId: "session-fresh",
    });
    expect(toLocalSessionIds({ type: "relay_input", sessionId: "session-fresh" }, ids).sessionId).toBe("session-1-abc");
    // Other users' sessions are left alone.
    expect(toLocalSessionIds({ type: "relay_input", sessionId: "session-9" }, ids).sessionId).toBe("session-9");
  });

  it("forgets a closed session's relay id", () => {
    const ids = new RelaySessionIds(() => "session-fresh");
    ids.reassign("a");
    ids.forget("a");
    expect(ids.relayIdOf("a")).toBe("a");
    expect(ids.localIdOf("session-fresh")).toBe("session-fresh");
  });
});
