// ---------------------------------------------------------------------------
// Forwarding an observed session's transcript: debounced reads, one read at a
// time per session, capped batches, and the totals (model, cost, lines).
// ---------------------------------------------------------------------------

import { LIVE_SESSION_LIMITS } from "../contracts/live-sessions.js";
import { patchSession, stableKey, TRANSCRIPT_DEBOUNCE_MS, type ObservedEnv, type ObservedSession } from "./observed-session-model.js";
import { metadataMessage } from "./observed-messages.js";
import { inBatches } from "./observed-values.js";
import type { TranscriptChunk } from "./transcript.js";

export function sendMetadata(env: ObservedEnv, session: ObservedSession): void {
  const msg = metadataMessage(session);
  if (msg) env.send(msg);
}

/** Forward a chunk read from the transcript and merge its totals. */
function forwardChunk(env: ObservedEnv, session: ObservedSession, chunk: TranscriptChunk): void {
  const batch = LIVE_SESSION_LIMITS.transcriptEventsPerMessage;
  // A session seen mid-way (the daemon started later): only its recent turns.
  const events = session.transcriptFirstRead ? chunk.events.slice(-batch) : chunk.events;
  patchSession(session, { transcriptOffset: chunk.offset, transcriptFirstRead: false });
  inBatches(events, batch).forEach((part) =>
    env.send({ type: "cli_observed_transcript", sessionId: session.sessionId, events: part }),
  );
  const before = stableKey(session.metadata);
  patchSession(session, { metadata: { ...session.metadata, ...chunk.metadata } });
  if (stableKey(session.metadata) !== before) sendMetadata(env, session);
}

/** Read new lines and forward them. A failed read is logged; a failure while forwarding rejects. */
function readAndSend(env: ObservedEnv, session: ObservedSession): Promise<void> {
  const path = session.transcriptPath;
  if (!path) return Promise.resolve();
  return env.readTranscript(path, session.transcriptOffset).then(
    (chunk) => forwardChunk(env, session, chunk),
    (err: unknown) => env.log(`transcript read failed: ${err instanceof Error ? err.message : String(err)}`),
  );
}

/** Claim the session for one read; the claim is released when the read settles. */
async function claimAndRead(env: ObservedEnv, session: ObservedSession): Promise<void> {
  const run = readAndSend(env, session);
  patchSession(session, { transcriptBusy: run });
  try {
    await run;
  } finally {
    patchSession(session, { transcriptBusy: null });
  }
}

/**
 * Read new transcript lines and forward them (one read at a time per session).
 * After a running read settles, the check and the claim happen in the same tick.
 */
export function flushTranscript(env: ObservedEnv, session: ObservedSession): Promise<void> {
  const busy = session.transcriptBusy;
  return busy ? busy.then(() => flushTranscript(env, session)) : claimAndRead(env, session);
}

/** Wait for a running read, then read once more (without claiming the session). */
function readWhenIdle(env: ObservedEnv, session: ObservedSession): Promise<void> {
  const busy = session.transcriptBusy;
  return busy ? busy.then(() => readWhenIdle(env, session)) : readAndSend(env, session);
}

/** The last turns before the session goes away. Best effort: the session ends either way. */
export async function readLastTurns(env: ObservedEnv, session: ObservedSession): Promise<void> {
  try {
    await readWhenIdle(env, session);
  } catch {
    // Best effort: the session ends either way.
  }
}

export function scheduleTranscript(env: ObservedEnv, session: ObservedSession): void {
  if (!session.transcriptPath || session.transcriptTimer) return;
  const timer = env.timer(() => {
    patchSession(session, { transcriptTimer: null });
    void flushTranscript(env, session);
  }, TRANSCRIPT_DEBOUNCE_MS);
  patchSession(session, { transcriptTimer: timer });
}
