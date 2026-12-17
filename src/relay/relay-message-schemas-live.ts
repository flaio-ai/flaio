// ---------------------------------------------------------------------------
// Zod schemas round 3 added or changed for Relay -> CLI messages: a refused
// session registration, an answer from the web, and the knowledge fields of
// team memory items and proposal results. Joined into
// RelayToCliMsgSchema by relay-message-schemas.ts.
// ---------------------------------------------------------------------------

import { z } from "zod";
import { LIVE_SESSION_LIMITS } from "../contracts/live-sessions.js";
import { sanitizeDisplayBlock, sanitizeDisplayText } from "../terminal/safe-text.js";
import { KNOWLEDGE_KINDS, KNOWLEDGE_VISIBILITIES, TEAM_MEMORY_LAYERS, TEAM_MEMORY_LIMITS } from "../contracts/supervisor.js";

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

export const TeamMemoryItemSchema = z.object({
  id: z.string().min(1),
  /** Written by any member: escape sequences and control characters are removed on arrival. */
  title: z.string().max(TEAM_MEMORY_LIMITS.title).transform(sanitizeDisplayText),
  body: z.string().max(TEAM_MEMORY_LIMITS.body).transform(sanitizeDisplayBlock),
  scope: z.enum(["repo", "team", "org"]),
  updatedAt: z.number(),
  kind: z.enum(KNOWLEDGE_KINDS).optional(),
  layer: z.enum(TEAM_MEMORY_LAYERS).optional(),
  visibility: z.enum(KNOWLEDGE_VISIBILITIES).optional(),
});

export const RelayMemoryProposeResultSchema = z.object({
  type: z.literal("relay_memory_propose_result"),
  requestId: z.string(),
  proposalId: z.string().nullable(),
  error: z.string().nullable(),
  status: z.enum(["active", "pending"]).nullable().optional(),
});
