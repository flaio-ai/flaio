import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TeamMemoryItem } from "../contracts/supervisor.js";
import { getToolHandler, _clearToolHandlers } from "../mcp/tool-registry.js";
import { relayStore } from "../relay/relay-store.js";
import { appStore } from "../store/app-store.js";
import { settingsStore } from "../store/settings-store.js";
import { initTeamMemory, isTeamMemoryEnabled, teamMemory } from "./index.js";
import { getMemoryDelivery } from "./session-spawn.js";
import { RELAY_NOT_CONNECTED_MESSAGE } from "./team-memory.js";

const item: TeamMemoryItem = { id: "m1", title: "Deploys", body: "Use the workflow.", scope: "repo", updatedAt: 1 };
const CWD = "/work/index-test";

let stop: () => void;
let originalConfig: ReturnType<typeof settingsStore.getState>["config"];

function setMemoryEnabled(enabled: boolean) {
  // setState, not update(): nothing is written to the user's settings file.
  settingsStore.setState((prev) => ({ config: { ...prev.config, memory: { enabled } } }));
}

beforeEach(() => {
  _clearToolHandlers();
  originalConfig = settingsStore.getState().config;
  setMemoryEnabled(true);
  relayStore.setState({ connectionStatus: "connected", isLoggedIn: true });
  teamMemory.setSender(() => {});
  stop = initTeamMemory();
});

afterEach(() => {
  stop();
  for (const s of appStore.getState().sessions) appStore.getState().closeSession(s.id);
  teamMemory.forgetAll();
  teamMemory.setSender(null);
  relayStore.setState({ connectionStatus: "disconnected", isLoggedIn: false });
  settingsStore.setState({ config: originalConfig });
  _clearToolHandlers();
});

function newSession() {
  const session = appStore.getState().createSession("claude", CWD, 80, 24);
  if (!session) throw new Error("no claude driver");
  return session;
}

describe("initTeamMemory", () => {
  it("registers both tool handlers once, and detaches them on stop", () => {
    expect(getToolHandler("search_team_memory")).toBeTypeOf("function");
    expect(getToolHandler("propose_memory")).toBeTypeOf("function");
    // A second call is the same wiring, not a second registration.
    expect(initTeamMemory()).toBe(stop);
    stop();
    expect(getToolHandler("search_team_memory")).toBeUndefined();
    expect(getToolHandler("propose_memory")).toBeUndefined();
    stop = initTeamMemory();
  });

  it("stores memory for a live session and clears it when the session closes", () => {
    const session = newSession();
    teamMemory.handleTeamMemory({ type: "relay_team_memory", sessionId: session.id, orgId: "o", repoFullName: "acme/api", entries: [item] });
    expect(teamMemory.store.getForSession(session.id)?.entries).toEqual([item]);

    appStore.getState().closeSession(session.id);
    expect(teamMemory.store.getForSession(session.id)).toBeUndefined();
    expect(getMemoryDelivery(session.id)).toBeUndefined();
    // The next session in the same directory can start with it.
    expect(teamMemory.store.getForCwd(CWD)?.entries).toEqual([item]);
  });

  it("fails open requests when the relay connection drops", async () => {
    const pending = teamMemory.search({ sessionId: "nobody" }, "deploy", 5);
    const outcome = expect(pending).rejects.toThrow(RELAY_NOT_CONNECTED_MESSAGE);
    relayStore.setState({ connectionStatus: "connecting" });
    await outcome;
  });

  it("forgets everything on logout", () => {
    const session = newSession();
    teamMemory.handleTeamMemory({ type: "relay_team_memory", sessionId: session.id, orgId: "o", repoFullName: "acme/api", entries: [item] });
    relayStore.setState({ isLoggedIn: false });
    expect(teamMemory.store.getForSession(session.id)).toBeUndefined();
    expect(teamMemory.store.getForCwd(CWD)).toBeUndefined();
  });

  it("follows memory.enabled: off forgets what was delivered and ignores new deliveries", () => {
    const session = newSession();
    teamMemory.handleTeamMemory({ type: "relay_team_memory", sessionId: session.id, orgId: "o", repoFullName: "acme/api", entries: [item] });
    expect(isTeamMemoryEnabled()).toBe(true);

    setMemoryEnabled(false);
    expect(isTeamMemoryEnabled()).toBe(false);
    expect(teamMemory.store.getForCwd(CWD)).toBeUndefined();
    teamMemory.handleTeamMemory({ type: "relay_team_memory", sessionId: session.id, orgId: "o", repoFullName: "acme/api", entries: [item] });
    expect(teamMemory.store.getForSession(session.id)).toBeUndefined();
  });

  it("counts a settings object from before the key existed as on", () => {
    settingsStore.setState((prev) => ({ config: { ...prev.config, memory: undefined as never } }));
    expect(isTeamMemoryEnabled()).toBe(true);
  });
});
