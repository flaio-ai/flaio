import { describe, expect, it } from "vitest";
import type { TeamMemoryItem } from "../contracts/supervisor.js";
import { ObservedSessionIndex } from "./observed-index.js";
import { attentionMessage, endedSession, metadataMessage, registerMessage, statusMessage } from "./observed-messages.js";
import { detectedRepo, repoDetectSessionId } from "./observed-relay.js";
import { TeamNotesCache } from "./observed-context.js";
import { newObservedSession, patchSession, sessionKey, stableKey, type NewSessionFields } from "./observed-session-model.js";

const fields = (over: Partial<NewSessionFields> = {}): NewSessionFields => ({
  sessionId: "obs-1",
  claudeSessionId: "c-1",
  claudePid: 42,
  cwd: "/w",
  transcriptPath: null,
  entrypoint: "cli",
  parentSessionId: null,
  now: 5,
  ...over,
});

const note = (id: string, visibility?: "team"): TeamMemoryItem => ({ id, title: id, body: "", scope: "repo", updatedAt: 0, ...(visibility ? { visibility } : {}) }) as TeamMemoryItem;

describe("session record", () => {
  it("keys by pid + cwd, else by the Claude session id", () => {
    expect(sessionKey(42, "/w", "c-1")).toBe("pid:42:/w");
    expect(sessionKey(0, "/w", "c-1")).toBe("sid:c-1");
  });

  it("stableKey serialises, and is empty for what cannot be serialised", () => {
    expect(stableKey({ a: 1 })).toBe('{"a":1}');
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(stableKey(cyclic)).toBe("");
    expect(stableKey(undefined)).toBe("");
  });

  it("patchSession updates the same record", () => {
    const s = newObservedSession(fields());
    patchSession(s, { lastEventAt: 9 });
    expect(s.lastEventAt).toBe(9);
    expect(s.startedAt).toBe(5);
  });
});

describe("relay messages", () => {
  it("registers an interactive session with pid and entrypoint", () => {
    const msg = registerMessage(newObservedSession(fields({ parentSessionId: "p-1" })), "runner-1");
    expect(msg).toMatchObject({ type: "cli_register_session", status: "starting", interactive: true, parentSessionId: "p-1", runnerId: "runner-1", observed: { claudeSessionId: "c-1", claudePid: 42, entrypoint: "cli" } });
  });

  it("registers SDK sessions as not interactive and leaves out empty fields", () => {
    const msg = registerMessage(newObservedSession(fields({ entrypoint: "sdk-ts", claudePid: 0 })), undefined);
    expect(msg).toMatchObject({ interactive: false, observed: { claudeSessionId: "c-1", entrypoint: "sdk-ts" } });
    expect(msg).not.toHaveProperty("runnerId");
    expect(msg).not.toHaveProperty("parentSessionId");
    expect((msg as { observed: object }).observed).not.toHaveProperty("claudePid");
  });

  it("status and metadata are null until there is something to send", () => {
    const s = newObservedSession(fields());
    expect(statusMessage(s)).toBeNull();
    expect(metadataMessage(s)).toBeNull();
    patchSession(s, { status: { agentStatus: "running", detailed: { state: "thinking" } }, metadata: { model: "m" } });
    expect(statusMessage(s)).toMatchObject({ type: "cli_session_status", status: "running", detailedState: "thinking" });
    expect(metadataMessage(s)).toMatchObject({ type: "cli_session_metadata", modelId: "m" });
  });

  it("attention carries resolutions only when there are some", () => {
    const s = newObservedSession(fields());
    expect(attentionMessage(s)).toEqual({ type: "cli_session_attention", sessionId: "obs-1", attention: [] });
    patchSession(s, { resolved: [{ requestId: "r", reason: "superseded", at: 1 }] });
    expect(attentionMessage(s)).toMatchObject({ resolved: [{ requestId: "r" }] });
  });

  it("endedSession copies what the summary step needs", () => {
    expect(endedSession(newObservedSession(fields()), 9, "idle")).toEqual({ sessionId: "obs-1", claudeSessionId: "c-1", cwd: "/w", transcriptPath: null, startedAt: 5, endedAt: 9, reason: "idle", repo: null, metadata: {} });
  });
});

describe("relay requests", () => {
  it("names the session of a repo-detection request only", () => {
    expect(repoDetectSessionId("repo-detect-obs-1")).toBe("obs-1");
    expect(repoDetectSessionId("viewer-request-1")).toBeNull();
    expect(repoDetectSessionId("repo-detect-")).toBe("");
  });

  it("reads the detected repo and its summaries setting", () => {
    const msg = { type: "relay_repo_detected", sessionId: "s", orgId: "o", repoFullName: "a/b" } as const;
    expect(detectedRepo(msg)).toEqual({ orgId: "o", repoFullName: "a/b", summariesEnabled: false });
    expect(detectedRepo({ ...msg, sessionSummariesEnabled: true } as typeof msg)).toMatchObject({ summariesEnabled: true });
  });
});

describe("TeamNotesCache", () => {
  it("keeps workspace notes per directory and never private team notes", () => {
    const cache = new TeamNotesCache();
    cache.remember("/w", [note("a"), note("b", "team")], "acme/app", "<relay prompt with the private note>");
    // The relay's prompt rendered the private note too: it is not kept.
    expect(cache.get("/w")).toEqual({ notes: [note("a")], repoFullName: "acme/app", prompt: null });
    cache.remember("/x", [note("a")], "acme/app", "<relay prompt>");
    expect(cache.get("/x")?.prompt).toBe("<relay prompt>");
    cache.clear();
    expect(cache.has("/w")).toBe(false);
  });

  it("is empty for an unknown directory", () => {
    expect(new TeamNotesCache().get("/nowhere")).toBeUndefined();
  });
});

describe("ObservedSessionIndex", () => {
  it("finds by conversation, else by process and directory", () => {
    const index = new ObservedSessionIndex();
    const s = newObservedSession(fields());
    index.add(s);
    expect(index.find("c-1", 0, "")).toBe(s);
    expect(index.find("c-2", 42, "/w")).toBe(s);
    expect(index.find("c-2", 0, "/w")).toBeUndefined();
  });

  it("switching the conversation remembers the old one as ended; removing forgets the session", () => {
    const index = new ObservedSessionIndex();
    const s = newObservedSession(fields());
    index.add(s);
    index.switchConversation(s, "c-2");
    expect(s.claudeSessionId).toBe("c-2");
    expect(index.hasEnded("c-1")).toBe(true);
    expect(index.flaioIdFor("c-1")).toBeNull();
    expect(index.flaioIdFor("c-2")).toBe("obs-1");
    index.remove(s);
    expect(index.has("obs-1")).toBe(false);
    expect(index.hasEnded("c-2")).toBe(true);
    expect(index.size).toBe(0);
  });
});
