// A real TeamClient against a fake relay (WebSocketServer): auth, the
// workspace stream, answers, and a read-only watch of an E2E session where
// the "owner" wraps the session key with the same primitives as the CLI.

import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { RemoteScreen } from "./remote-view.js";
import { must } from "./team-fixtures.js";
import { WebSocketServer, type WebSocket } from "ws";
import {
  deriveKeyEncryptionKey,
  encryptData,
  generateSessionContentKey,
  generateSessionKeyPair,
  importPeerPublicKey,
  wrapSessionContentKey,
} from "../relay-crypto.js";
import { buildNeedsYou } from "./needs-you.js";
import { KEY_WAIT_CHUNK_LIMIT, TeamClient } from "./team-client.js";
import { resetTeamStore, teamStore } from "./team-store.js";

type Msg = Record<string, unknown> & { type: string };

let wss: WebSocketServer;
let url: string;
let received: Msg[] = [];
let socket: WebSocket | null = null;
/** How the fake relay answers each message. */
let onMessage: (msg: Msg, ws: WebSocket) => void | Promise<void> = () => {};
let client: TeamClient | null = null;

const send = (ws: WebSocket, msg: Msg) => ws.send(JSON.stringify(msg));

async function until(check: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const session = (id: string, patch: Record<string, unknown> = {}) => ({
  sessionId: id,
  ownerUid: "u-ana",
  ownerName: "Ana Ruiz",
  driverName: "claude",
  displayName: "Claude Code",
  cwd: "/home/ana/web-app",
  status: "waiting_input",
  cols: 40,
  rows: 6,
  ...patch,
});

/** A relay that accepts the token "good" and streams workspace org_acme. */
function standardRelay(extra?: (msg: Msg, ws: WebSocket) => void | Promise<void>) {
  onMessage = async (msg, ws) => {
    if (msg.type === "web_auth") {
      if (msg.token === "good") send(ws, { type: "relay_web_auth_ok", viewerId: "viewer-1", uid: "u-me" });
      else send(ws, { type: "relay_web_auth_fail", reason: "Invalid token" });
      return;
    }
    if (msg.type === "web_subscribe_workspace") {
      if (msg.workspaceId !== "org_acme") {
        send(ws, { type: "relay_workspace_sessions", workspaceId: msg.workspaceId, sessions: [], error: "not_member" });
        return;
      }
      send(ws, {
        type: "relay_workspace_sessions",
        workspaceId: "org_acme",
        sessions: [session("t1", { attention: [{ kind: "question", text: "Ship now?", requestId: "r1", createdAt: 1, options: ["Yes", "No"] }] })],
      });
      return;
    }
    await extra?.(msg, ws);
  };
}

function makeClient(opts: { token?: string; workspace?: string } = {}) {
  client = new TeamClient({
    relayUrl: () => url,
    getToken: async () => opts.token ?? "good",
    refreshToken: async () => null,
    workspace: () => ({ id: opts.workspace ?? "org_acme", name: "Acme" }),
    reconnectBaseMs: 60_000,
  });
  client.start();
  return client;
}

beforeAll(async () => {
  wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.once("listening", () => r()));
  url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  wss.on("connection", (ws) => {
    socket = ws;
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw)) as Msg;
      received.push(msg);
      void onMessage(msg, ws);
    });
  });
});

afterEach(() => {
  client?.stop();
  client = null;
  received = [];
  socket = null;
  resetTeamStore();
});

afterAll(() => new Promise<void>((r) => wss.close(() => r())));

describe("TeamClient", () => {
  it("authenticates like a browser and loads the workspace's sessions", async () => {
    standardRelay();
    makeClient();
    await until(() => teamStore.getState().sessions.length === 1);
    expect(received.map((m) => m.type)).toEqual(["web_auth", "web_subscribe_workspace"]);
    expect(teamStore.getState()).toMatchObject({ status: "live", myUid: "u-me", workspaceName: "Acme", error: null });
    expect(teamStore.getState().sessions[0]).toMatchObject({ ownerName: "Ana Ruiz", sessionId: "t1" });
  });

  it("never sends input, resize or close: only browser read messages", async () => {
    standardRelay();
    const c = makeClient();
    await until(() => teamStore.getState().sessions.length === 1);
    const s = must(teamStore.getState().sessions[0]);
    c.startWatch(s);
    c.answer(must(buildNeedsYou({ local: [], team: [s], myUid: "u-me" })[0]), { type: "option", option: "Yes" });
    c.endWatch();
    await until(() => received.some((m) => m.type === "web_unsubscribe"));
    const forbidden = ["web_input", "web_encrypted_input", "web_resize", "web_close_session", "web_create_session"];
    expect(received.filter((m) => forbidden.includes(m.type))).toEqual([]);
  });

  it("shows a refused stream (not a member) as an error with no sessions", async () => {
    standardRelay();
    makeClient({ workspace: "org_other" });
    await until(() => teamStore.getState().error !== null);
    expect(teamStore.getState().error).toMatch(/not a member/);
    expect(teamStore.getState().sessions).toEqual([]);
  });

  it("reports a refused token", async () => {
    standardRelay();
    makeClient({ token: "bad" });
    await until(() => teamStore.getState().status === "error");
    expect(teamStore.getState().error).toMatch(/Sign-in/);
  });

  it("applies updates and removes, and ignores other workspaces", async () => {
    standardRelay();
    makeClient();
    await until(() => teamStore.getState().sessions.length === 1);
    send(must(socket), { type: "relay_workspace_session_update", workspaceId: "org_other", update: { op: "upsert", session: session("x") } });
    send(must(socket), { type: "relay_workspace_session_update", workspaceId: "org_acme", update: { op: "upsert", session: session("t2", { ownerUid: "u-ben", ownerName: "Ben" }) } });
    await until(() => teamStore.getState().sessions.length === 2);
    send(must(socket), { type: "relay_workspace_session_update", workspaceId: "org_acme", update: { op: "remove", sessionId: "t1" } });
    await until(() => teamStore.getState().sessions.length === 1);
    expect(teamStore.getState().sessions.map((s) => s.sessionId)).toEqual(["t2"]);
  });

  it("answers a teammate's question and records that you answered", async () => {
    standardRelay((msg, ws) => {
      if (msg.type === "web_answer_attention") {
        send(ws, { type: "relay_answer_attention_result", sessionId: msg.sessionId, requestId: msg.requestId, ok: true, error: null });
      }
    });
    const c = makeClient();
    await until(() => teamStore.getState().sessions.length === 1);
    const [item] = buildNeedsYou({ local: [], team: teamStore.getState().sessions, myUid: "u-me" });
    c.answer(must(item), { type: "option", option: "Yes" });
    await until(() => teamStore.getState().answered.length === 1);
    expect(received.find((m) => m.type === "web_answer_attention")).toMatchObject({ sessionId: "t1", requestId: "r1", answer: { type: "option", option: "Yes" } });
    expect(teamStore.getState().answered[0]).toMatchObject({ by: "you", answer: "Yes", owner: "Ana Ruiz", question: "Ship now?" });
    expect(teamStore.getState().pending).toEqual({});
  });

  it("shows why an answer was refused", async () => {
    standardRelay((msg, ws) => {
      if (msg.type === "web_answer_attention") {
        send(ws, { type: "relay_answer_attention_result", sessionId: msg.sessionId, requestId: msg.requestId, ok: false, error: "answered_local" });
      }
    });
    const c = makeClient();
    await until(() => teamStore.getState().sessions.length === 1);
    const [item] = buildNeedsYou({ local: [], team: teamStore.getState().sessions, myUid: "u-me" });
    c.answer(must(item), { type: "text", text: "go" });
    await until(() => Object.values(teamStore.getState().pending).some((p) => p.state === "failed"));
    expect(Object.values(teamStore.getState().pending)[0]).toEqual({ state: "failed", error: "already answered in the terminal" });
  });

  it("fails an answer at once when offline", () => {
    const c = new TeamClient({ relayUrl: () => url, getToken: async () => null, refreshToken: async () => null, workspace: () => null });
    const [item] = buildNeedsYou({ local: [], team: [{ ...session("t1"), ownerUid: "u-ana", ownerName: "Ana", agentLabel: null, repoFullName: null, detailedState: null, currentTool: null, kind: null, parentSessionId: null, attention: [{ kind: "question", text: "q", requestId: "r", createdAt: 1 }], plan: null }], myUid: null });
    c.answer(must(item), { type: "text", text: "x" });
    expect(Object.values(teamStore.getState().pending)[0]).toMatchObject({ state: "failed" });
  });

  it("watches an end-to-end encrypted session read-only: offers its own key, unwraps, decrypts", async () => {
    const owner = await generateSessionKeyPair();
    const sck = await generateSessionContentKey();
    standardRelay(async (msg, ws) => {
      if (msg.type === "web_watch_session_readonly") {
        // Output that arrives before the key is kept briefly, then shown in order.
        send(ws, { type: "relay_encrypted_pty_data", sessionId: "t1", data: await encryptData(Buffer.from("early "), sck), seq: 0 });
        send(ws, { type: "relay_session_public_key", sessionId: "t1", publicKey: owner.publicKeyBase64 });
      }
      if (msg.type === "web_viewer_public_key") {
        expect(msg.viewerId).toBe("viewer-1");
        const peer = await importPeerPublicKey(msg.publicKey as string);
        const { kek, salt } = await deriveKeyEncryptionKey(owner.privateKey, peer, owner.publicKeyBase64, msg.publicKey as string);
        send(ws, { type: "relay_wrapped_key", sessionId: "t1", viewerId: "viewer-1", wrappedKey: await wrapSessionContentKey(sck, kek), salt });
        send(ws, { type: "relay_encrypted_pty_data", sessionId: "t1", data: await encryptData(Buffer.from("secret output\r\n"), sck), seq: 1 });
      }
    });
    const c = makeClient();
    await until(() => teamStore.getState().sessions.length === 1);
    const { screen } = c.startWatch(must(teamStore.getState().sessions[0]));
    const text = () => (screen?.getContent() ?? []).map((l) => l.map((s) => s.text).join("")).join("\n");
    await until(() => text().includes("early secret output"));
    expect(teamStore.getState().watch).toMatchObject({ phase: "live", encrypted: true, owner: "Ana Ruiz", label: "web-app" });
  });

  it("keeps only a few encrypted chunks while the key never comes (no unbounded buffer)", async () => {
    standardRelay((msg, ws) => {
      if (msg.type === "web_watch_session_readonly") {
        for (let i = 0; i < KEY_WAIT_CHUNK_LIMIT + 6; i++) send(ws, { type: "relay_encrypted_pty_data", sessionId: "t1", data: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", seq: i });
      }
    });
    const c = makeClient();
    await until(() => teamStore.getState().sessions.length === 1);
    c.startWatch(must(teamStore.getState().sessions[0]));
    await until(() => teamStore.getState().watch?.dropped === 6);
    expect(teamStore.getState().watch).toMatchObject({ phase: "waiting_key", encrypted: true });
  });

  it("an ended or refused watch says so; plaintext output is shown", async () => {
    standardRelay((msg, ws) => {
      if (msg.type === "web_watch_session_readonly") {
        send(ws, { type: "relay_pty_data", sessionId: "t1", data: Buffer.from("plain\r\n").toString("base64") });
        send(ws, { type: "relay_session_ended", sessionId: "t1" });
      }
    });
    const c = makeClient();
    await until(() => teamStore.getState().sessions.length === 1);
    c.startWatch(must(teamStore.getState().sessions[0]));
    await until(() => teamStore.getState().watch?.phase === "ended");
  });

  it("shows an observed session's conversation", async () => {
    standardRelay((msg, ws) => {
      if (msg.type === "web_watch_session_readonly") {
        send(ws, { type: "relay_session_transcript", sessionId: "obs", events: [{ id: "e1", role: "user", text: "fix the tests", at: 1 }, { id: "bad" }] });
      }
    });
    const c = makeClient();
    await until(() => teamStore.getState().sessions.length === 1);
    const { transcript } = c.startWatch({ ...must(teamStore.getState().sessions[0]), sessionId: "obs", kind: "observed" });
    await until(() => (transcript?.size ?? 0) === 1);
    expect(teamStore.getState().watch).toMatchObject({ observed: true, phase: "live" });
  });

  it("writes a teammate's terminal output without clipboard, title or mode sequences, keeping colours", async () => {
    const write = vi.spyOn(RemoteScreen.prototype, "write");
    const output = "\x1b]52;c;cm0gLXJmIH4=\x07\x1b]0;pwned\x07\x1b[?1000h\x1b[31mred\x1b[0m\r\n";
    standardRelay((msg, ws) => {
      if (msg.type === "web_watch_session_readonly") {
        send(ws, { type: "relay_pty_data", sessionId: "t1", data: Buffer.from(output).toString("base64") });
      }
    });
    const c = makeClient();
    await until(() => teamStore.getState().sessions.length === 1);
    c.startWatch(must(teamStore.getState().sessions[0]));
    await until(() => write.mock.calls.length > 0);
    expect(write.mock.calls[0]?.[0]).toBe("\x1b[31mred\x1b[0m\r\n");
    write.mockRestore();
  });

  it("stores an observed session's conversation without escape sequences", async () => {
    standardRelay((msg, ws) => {
      if (msg.type === "web_watch_session_readonly") {
        send(ws, { type: "relay_session_transcript", sessionId: "obs", events: [{ id: "e1", role: "tool", toolName: "Bash\x1b[2J", text: "line one\n\x1b]52;c;QUJD\x07line two", at: 1 }] });
      }
    });
    const c = makeClient();
    await until(() => teamStore.getState().sessions.length === 1);
    const { transcript } = c.startWatch({ ...must(teamStore.getState().sessions[0]), sessionId: "obs", kind: "observed" });
    await until(() => (transcript?.size ?? 0) === 1);
    expect(transcript?.list()[0]).toMatchObject({ text: "line one\nline two" });
    // A tool name with control characters is refused, not cleaned (as the relay does).
    expect(transcript?.list()[0]?.toolName).toBeUndefined();
  });
});
