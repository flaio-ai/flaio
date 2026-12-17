// ---------------------------------------------------------------------------
// Session ids as the relay knows them.
//
// The relay keys sessions by id across all users and refuses an id another
// user already holds (relay_session_register_refused, session_id_in_use). It
// cannot tell the squatter from the victim, so ids must be unguessable: every
// id carries 128 random bits (newSessionIdSuffix), and when one is refused
// anyway the session is registered again under a fresh random id. Locally the
// session keeps its id (stores, tickets, team memory, handoff all use it):
// this registry maps it to the id the relay knows, and the relay client
// translates at its send and receive edges.
// ---------------------------------------------------------------------------

import { randomBytes } from "node:crypto";

/** Random bytes in every session id the relay sees (128 bits). */
export const SESSION_ID_RANDOM_BYTES = 16;

/** How often one session is registered again under a fresh id before it stays local. */
export const MAX_SESSION_REKEYS = 3;

/** 32 hex characters: 128 random bits. */
export function newSessionIdSuffix(): string {
  return randomBytes(SESSION_ID_RANDOM_BYTES).toString("hex");
}

/** A fresh relay id for a session whose id was refused. */
export function freshRelaySessionId(): string {
  return `session-${newSessionIdSuffix()}`;
}

/** Local session id <-> the id the relay knows it by. Identity unless a registration was refused. */
export class RelaySessionIds {
  private relayByLocal: ReadonlyMap<string, string> = new Map();
  private localByRelay: ReadonlyMap<string, string> = new Map();
  private reassignments: ReadonlyMap<string, number> = new Map();

  constructor(private readonly newId: () => string = freshRelaySessionId) {}

  relayIdOf(localId: string): string {
    return this.relayByLocal.get(localId) ?? localId;
  }

  localIdOf(relayId: string): string {
    return this.localByRelay.get(relayId) ?? relayId;
  }

  /**
   * Give a refused session a fresh relay id. Returns it, or null once the
   * session was refused MAX_SESSION_REKEYS times (it then stays local).
   */
  reassign(localId: string): string | null {
    const count = this.reassignments.get(localId) ?? 0;
    if (count >= MAX_SESSION_REKEYS) return null;
    const previous = this.relayByLocal.get(localId);
    const fresh = this.newId();
    this.relayByLocal = new Map([...this.relayByLocal, [localId, fresh]]);
    this.localByRelay = new Map([...[...this.localByRelay].filter(([relayId]) => relayId !== previous), [fresh, localId]]);
    this.reassignments = new Map([...this.reassignments, [localId, count + 1]]);
    return fresh;
  }

  /** The session is gone: forget its relay id. */
  forget(localId: string): void {
    const relayId = this.relayByLocal.get(localId);
    this.relayByLocal = new Map([...this.relayByLocal].filter(([id]) => id !== localId));
    this.localByRelay = new Map([...this.localByRelay].filter(([id]) => id !== relayId));
    this.reassignments = new Map([...this.reassignments].filter(([id]) => id !== localId));
  }
}

/**
 * A registration the relay refused: give the session a fresh relay id.
 * True when it should be registered again, false once it stays local.
 */
export function retryRefusedRegistration(ids: RelaySessionIds, localId: string, log: (line: string) => void): boolean {
  if (ids.reassign(localId) !== null) {
    log(`relay: session ${localId} id in use by another user, registering it under a fresh id`);
    return true;
  }
  log(`relay: session ${localId} not shared, its ids keep being refused by the relay`);
  return false;
}

type WithSessionIds = { sessionId?: unknown; parentSessionId?: unknown; plan?: unknown; type: string };

const SESSION_ID_FIELDS = ["sessionId", "parentSessionId"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An orchestrator plan with each step's child session id mapped. */
function mappedPlan(plan: unknown, map: (id: string) => string): unknown {
  if (!isRecord(plan) || !Array.isArray(plan.steps)) return plan;
  const steps = plan.steps.map((step: unknown) =>
    isRecord(step) && typeof step.childSessionId === "string" ? { ...step, childSessionId: map(step.childSessionId) } : step,
  );
  return { ...plan, steps };
}

/** `msg` with its session id fields (sessionId, parentSessionId, plan step children) mapped. */
export function mapSessionIds<T extends WithSessionIds>(msg: T, map: (id: string) => string): T {
  const fields = SESSION_ID_FIELDS.flatMap((field) => {
    const value = msg[field];
    return typeof value === "string" ? [[field, map(value)] as const] : [];
  });
  const plan = msg.plan === undefined ? {} : { plan: mappedPlan(msg.plan, map) };
  return { ...msg, ...Object.fromEntries(fields), ...plan };
}

/** An outgoing message of this CLI's own sessions, with the ids the relay knows them by. */
export function toRelaySessionIds<T extends WithSessionIds>(msg: T, ids: RelaySessionIds): T {
  return msg.type.startsWith("cli_") ? mapSessionIds(msg, (id) => ids.relayIdOf(id)) : msg;
}

/** An incoming relay message, with this CLI's local session ids. */
export function toLocalSessionIds<T extends WithSessionIds>(msg: T, ids: RelaySessionIds): T {
  return mapSessionIds(msg, (id) => ids.localIdOf(id));
}
