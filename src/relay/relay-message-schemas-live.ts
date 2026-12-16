// ---------------------------------------------------------------------------
// Zod schemas of the round 3 Relay -> CLI messages (live work): a refused
// session registration and an answer from the web. Joined into
// RelayToCliMsgSchema by relay-message-schemas.ts.
// ---------------------------------------------------------------------------

import { z } from "zod";
import { LIVE_SESSION_LIMITS } from "../contracts/live-sessions.js";

export const RelaySessionRegisterRefusedSchema = z.object({
  type: z.literal("relay_session_register_refused"),
  sessionId: z.string(),
  reason: z.literal("session_id_in_use"),
});

/** An answer from the web. Option and text values are capped like the relay caps them. */
export const AttentionAnswerSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("allow") }),
  z.object({ type: z.literal("deny"), reason: z.string().max(LIVE_SESSION_LIMITS.text).optional() }),
  z.object({ type: z.literal("option"), option: z.string().min(1).max(LIVE_SESSION_LIMITS.option) }),
  z.object({ type: z.literal("text"), text: z.string().min(1).max(LIVE_SESSION_LIMITS.text) }),
]);

export const RelayAnswerAttentionSchema = z.object({
  type: z.literal("relay_answer_attention"),
  sessionId: z.string().min(1).max(LIVE_SESSION_LIMITS.id),
  requestId: z.string().min(1).max(LIVE_SESSION_LIMITS.id),
  answer: AttentionAnswerSchema,
  answeredBy: z.object({ uid: z.string(), name: z.string().nullable() }),
});
