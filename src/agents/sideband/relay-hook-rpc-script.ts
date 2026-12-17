// ---------------------------------------------------------------------------
// relay-hook-rpc.mjs: the zero-dependency Node helper for the three Claude
// Code events that wait for an answer. Installed next to relay-hook.sh in
// ~/.config/flaio/hooks/ (see installHookScripts).
//
//   relay-hook-rpc.mjs session-start   SessionStart: ask the daemon for the
//                                      additionalContext (Flaio framing + team
//                                      notes), at most 3 s.
//   relay-hook-rpc.mjs permission      PermissionRequest: wait for an
//                                      allow/deny from the web. No output (the
//                                      local dialog decides) on "local",
//                                      timeout, close or any error.
//   relay-hook-rpc.mjs await-reply     Stop, registered async + asyncRewake:
//                                      wait for a free-text reply from the
//                                      web; print it to stderr and exit 2,
//                                      which wakes the idle session.
//   relay-hook-rpc.mjs notification    Notification, registered async: a Flaio
//                                      tab's notification goes to the app's
//                                      hooks.sock (Slack); nothing otherwise.
//   relay-hook-rpc.mjs forward         Fallback for relay-hook.sh when `nc` is
//                                      missing: send one stdin line as is.
//
// Rules: exit 0 with no output on every failure path (Claude then behaves as
// if the hook were not there); return at once when the daemon socket does not
// exist; do nothing for summary runs (FLAIO_SUMMARY_RUN=1).
//
// Managed sessions (started by a Flaio tab; same owner.pid rule as
// relay-hook.sh) keep the Flaio app's own path: their PermissionRequest and
// Notification go to the app's hooks.sock (what the old `npx tsx` hooks/hook.ts
// and notification-hook.ts did), and the other modes do nothing. Without
// FLAIO_HOOK_SOCKET, the default socket is only used when its directory is
// owned by this user and closed to others (on Linux it is under the shared
// /tmp); otherwise the app's fallback under ~/.config/flaio/run is tried.
//
// The script is plain JavaScript kept in a String.raw template: it must not
// contain a backtick or a dollar-brace sequence. relay-hook-rpc-script.test.ts
// runs it against a fake daemon.
// ---------------------------------------------------------------------------

export const RELAY_HOOK_RPC_MJS = String.raw`#!/usr/bin/env node
// relay-hook-rpc.mjs <mode> (Flaio). Never fails Claude: errors exit 0 with no output.
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

const mode = process.argv[2] || "";
const env = process.env;
const daemonSocket = env.FLAIO_DAEMON_SOCKET || path.join(os.homedir(), ".config", "flaio", "run", "daemon.sock");
const SESSION_START_BUDGET_MS = Number(env.FLAIO_HOOK_SESSION_START_MS) || 3000;
const PERMISSION_BUDGET_MS = Number(env.FLAIO_HOOK_PERMISSION_MS) || 590000;
const REPLY_BUDGET_MS = Number(env.FLAIO_HOOK_REPLY_MS) || 3590000;
const NOTIFICATION_BUDGET_MS = 5000;
const REPLY_PREFIX = "[Flaio reply from the user] ";

function quit(code) {
  process.exit(code || 0);
}

function readStdin() {
  try {
    return fs.readFileSync(0, "utf-8");
  } catch {
    return "";
  }
}

function parseJson(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function claudePid() {
  const n = Number(env.CLAUDE_PID);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function cleanId(value) {
  return String(value || "").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 128);
}

function isManaged() {
  const dir = env.FLAIO_SIDEBAND_DIR || env.CODE_RELAY_SIDEBAND_DIR;
  if (!dir) return false;
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
  } catch {
    return false;
  }
  let owner = "";
  try {
    owner = fs.readFileSync(path.join(dir, "owner.pid"), "utf-8").trim();
  } catch {
    owner = "";
  }
  return owner === "" || owner === String(env.CLAUDE_PID || "");
}

function socketExists(p) {
  try {
    return fs.statSync(p).isSocket();
  } catch {
    return false;
  }
}

// One NDJSON request; onLine gets each parsed reply line until it returns true.
function request(socketPath, message, budgetMs, onLine, onEnd) {
  let finished = false;
  let buffer = "";
  const conn = net.createConnection(socketPath);
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    conn.destroy();
    onEnd();
  };
  const timer = setTimeout(finish, budgetMs);
  conn.on("connect", () => conn.write(JSON.stringify(message) + "\n"));
  conn.on("data", (chunk) => {
    buffer += chunk.toString("utf-8");
    let nl = buffer.indexOf("\n");
    while (nl >= 0 && !finished) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      const msg = line ? parseJson(line) : null;
      if (msg && onLine(msg)) {
        finish();
        return;
      }
      nl = buffer.indexOf("\n");
    }
  });
  conn.on("error", finish);
  conn.on("close", finish);
}

function envelope(type, payload) {
  return {
    v: 1,
    type,
    claudePid: claudePid(),
    entrypoint: cleanId(env.CLAUDE_CODE_ENTRYPOINT),
    flaioParentSessionId: cleanId(env.FLAIO_SESSION_ID),
    payload,
  };
}

function permissionOutput(decision) {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });
}

function sessionStart(payload) {
  if (isManaged() || !socketExists(daemonSocket)) quit(0);
  request(daemonSocket, envelope("session_start", payload), SESSION_START_BUDGET_MS, (msg) => {
    if (msg.type !== "context" || typeof msg.additionalContext !== "string" || !msg.additionalContext) return false;
    process.stdout.write(
      JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: msg.additionalContext } }),
    );
    return true;
  }, () => quit(0));
}

function decisionFrom(msg, requestId) {
  if (msg.type !== "permission_decision" || msg.requestId !== requestId) return null;
  if (msg.behavior === "allow") {
    const decision = { behavior: "allow" };
    if (msg.updatedInput && typeof msg.updatedInput === "object") decision.updatedInput = msg.updatedInput;
    return decision;
  }
  if (msg.behavior === "deny") {
    const decision = { behavior: "deny", message: typeof msg.message === "string" && msg.message ? msg.message : "Denied from Flaio" };
    if (msg.interrupt === true) decision.interrupt = true;
    return decision;
  }
  return "local";
}

function isPrivateDir(dir) {
  if (typeof process.getuid !== "function") return true;
  try {
    const st = fs.lstatSync(dir);
    return st.isDirectory() && st.uid === process.getuid() && (st.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

function appHookSocket() {
  if (env.FLAIO_HOOK_SOCKET) return env.FLAIO_HOOK_SOCKET;
  const tag = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  const dirs = [path.join(os.tmpdir(), "flaio-" + tag), path.join(os.homedir(), ".config", "flaio", "run")];
  const dir = dirs.find((d) => isPrivateDir(d) && socketExists(path.join(d, "hooks.sock")));
  return dir ? path.join(dir, "hooks.sock") : "";
}

// The Flaio app's own permission path for its tabs (Slack and web approvals).
function managedPermission(payload) {
  const sock = appHookSocket();
  if (!sock || !socketExists(sock)) quit(0);
  const message = {
    type: "permission_request",
    payload: {
      toolName: payload.tool_name,
      toolInput: payload.tool_input,
      sessionId: payload.session_id,
      cwd: payload.cwd,
    },
  };
  request(sock, message, PERMISSION_BUDGET_MS, (msg) => {
    if (msg.type !== "permission_reply" || !msg.payload || typeof msg.payload !== "object") return false;
    const allowed = msg.payload.allowed === true;
    const text = typeof msg.payload.message === "string" && msg.payload.message ? msg.payload.message : "Denied";
    process.stdout.write(permissionOutput(allowed ? { behavior: "allow" } : { behavior: "deny", message: text }));
    return true;
  }, () => quit(0));
}

// A Flaio tab's notification, for the app to post to Slack (as the old notification-hook.ts did).
function notification(payload) {
  if (!isManaged()) quit(0);
  const sock = appHookSocket();
  if (!sock || !socketExists(sock)) quit(0);
  const message = {
    type: "notification",
    payload: { sessionId: payload.session_id, cwd: payload.cwd, message: payload.message, title: payload.title },
  };
  request(sock, message, NOTIFICATION_BUDGET_MS, () => true, () => quit(0));
}

function permission(payload) {
  if (isManaged()) return managedPermission(payload);
  if (!socketExists(daemonSocket)) quit(0);
  const requestId = randomUUID();
  const message = envelope("permission_request", payload);
  message.requestId = requestId;
  request(daemonSocket, message, PERMISSION_BUDGET_MS, (msg) => {
    const decision = decisionFrom(msg, requestId);
    if (decision === null) return false;
    if (decision !== "local") process.stdout.write(permissionOutput(decision));
    return true;
  }, () => quit(0));
}

function awaitReply(payload) {
  if (isManaged() || !socketExists(daemonSocket)) quit(0);
  const sessionId = typeof payload.session_id === "string" ? payload.session_id : "";
  if (!sessionId) quit(0);
  const message = envelope("await_reply", payload);
  message.sessionId = sessionId;
  let reply = null;
  request(daemonSocket, message, REPLY_BUDGET_MS, (msg) => {
    if (msg.type === "reply" && typeof msg.text === "string" && msg.text.trim()) {
      reply = msg.text.trim();
      return true;
    }
    return msg.type === "cancel";
  }, () => {
    if (reply === null) quit(0);
    process.stderr.write(REPLY_PREFIX + reply + "\n", () => quit(2));
  });
}

function forward(raw) {
  const line = raw.replace(/[\r\n]+/g, "");
  if (!line || !socketExists(daemonSocket)) quit(0);
  const conn = net.createConnection(daemonSocket);
  const timer = setTimeout(() => quit(0), 1000);
  conn.on("connect", () => conn.end(line + "\n"));
  conn.on("error", () => quit(0));
  conn.on("close", () => {
    clearTimeout(timer);
    quit(0);
  });
}

function main() {
  if (env.FLAIO_SUMMARY_RUN === "1") quit(0);
  const raw = readStdin();
  if (mode === "forward") return forward(raw);
  const payload = parseJson(raw);
  if (!payload) quit(0);
  if (mode === "session-start") return sessionStart(payload);
  if (mode === "permission") return permission(payload);
  if (mode === "await-reply") return awaitReply(payload);
  if (mode === "notification") return notification(payload);
  quit(0);
}

try {
  main();
} catch {
  quit(0);
}
`;
