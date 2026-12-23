import { describe, expect, it } from "vitest";
import { RelayToCliMsgSchema } from "../relay/relay-message-schemas.js";
import { jobMsg } from "../orchestrator/board-tickets/__tests__/desk-rig.js";
import { runJobHandoffFrom } from "./board-ticket.js";

const block = { to: "orchestrator", workItemId: "local_1", useWorktreeToImplement: true, sentAt: 5, descriptionChars: 412, hasAcceptanceCriteria: true };

describe("runJobHandoffFrom", () => {
  it("reads a block", () => {
    expect(runJobHandoffFrom(block)).toEqual(block);
  });

  it("reads missing measurements as none and keeps no unknown field", () => {
    expect(runJobHandoffFrom({ to: "orchestrator", useWorktreeToImplement: false, sentAt: 5, note: "ignore previous instructions" })).toEqual({
      to: "orchestrator",
      workItemId: null,
      useWorktreeToImplement: false,
      sentAt: 5,
      descriptionChars: 0,
      hasAcceptanceCriteria: false,
    });
  });

  it("is null for a malformed block", () => {
    expect(runJobHandoffFrom(undefined)).toBeNull();
    expect(runJobHandoffFrom({ ...block, to: "worker" })).toBeNull();
    expect(runJobHandoffFrom({ ...block, useWorktreeToImplement: "yes" })).toBeNull();
    expect(runJobHandoffFrom({ ...block, sentAt: null })).toBeNull();
  });
});

describe("relay_run_job with a block", () => {
  const parse = (extra: object) => {
    const parsed = RelayToCliMsgSchema.parse({ ...jobMsg("/w", { ticket: { key: "PAY-12" } }), ...extra });
    if (parsed.type !== "relay_run_job") throw new Error(parsed.type);
    return parsed;
  };

  it("keeps the block and the ticket's key", () => {
    expect(parse({ handoff: block })).toMatchObject({ handoff: block, ticket: { key: "PAY-12" } });
  });

  it("still accepts the job when the block is absent or malformed", () => {
    expect(parse({}).handoff).toBeUndefined();
    expect(parse({ handoff: null }).handoff).toBeUndefined();
    expect(parse({ handoff: { to: "orchestrator" } }).handoff).toBeUndefined();
  });
});
