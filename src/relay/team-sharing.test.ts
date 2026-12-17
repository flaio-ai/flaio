import { describe, expect, it } from "vitest";
import { parseConfig } from "../config/config.js";
import { answerPolicyFor, teamSharingFields } from "./team-sharing.js";

describe("team-sharing settings", () => {
  it("default to options-only answers and a shared terminal", () => {
    const { relay } = parseConfig({});
    expect(teamSharingFields(relay)).toEqual({ allowTeammateTextAnswers: false, shareTerminalWithTeam: true });
    expect(answerPolicyFor(relay, "u1")).toEqual({ ownUid: "u1", allowTeammateTextAnswers: false });
  });

  it("carry the owner's choices to the relay and the answer check", () => {
    const { relay } = parseConfig({ relay: { allowTeammateTextAnswers: true, shareTerminalWithTeam: false } });
    expect(teamSharingFields(relay)).toEqual({ allowTeammateTextAnswers: true, shareTerminalWithTeam: false });
    expect(answerPolicyFor(relay, null)).toEqual({ ownUid: null, allowTeammateTextAnswers: true });
  });
});

describe("teamSharingClaim", () => {
  it("sends the settings the user saved with each session registration", async () => {
    const { settingsStore } = await import("../store/settings-store.js");
    const { teamSharingClaim } = await import("./relay-live-wiring.js");
    settingsStore.setState((s) => ({ config: { ...s.config, relay: { ...s.config.relay, allowTeammateTextAnswers: true, shareTerminalWithTeam: false } } }));
    expect(teamSharingClaim()).toEqual({ allowTeammateTextAnswers: true, shareTerminalWithTeam: false });
  });
});
