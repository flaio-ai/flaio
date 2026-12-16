import { describe, expect, it } from "vitest";
import { approvalKeysFor, planAnswer, selectOptionKeys, typeAfterDialog, DIALOG_CLOSE_DELAY_MS } from "./answer.js";
import type { OpenAttention } from "./extract.js";

const approval: OpenAttention = {
  channel: "permission",
  attention: { kind: "approval", text: "Allow Bash: ls?", requestId: "r1", createdAt: 1, toolName: "Bash" },
};
const choice: OpenAttention = {
  channel: "choice",
  attention: { kind: "question", text: "Which DB?", options: ["Postgres", "SQLite"], requestId: "r2", createdAt: 1 },
};
const prompt: OpenAttention = { channel: "prompt", attention: { kind: "question", text: "Push?", requestId: "r3", createdAt: 1 } };

describe("planAnswer", () => {
  it("uses each driver's approval keys", () => {
    expect(planAnswer(approval, { type: "allow" }, "claude")).toEqual({ ok: true, steps: [{ kind: "keys", data: "1" }] });
    expect(planAnswer(approval, { type: "allow" }, "codex")).toEqual({ ok: true, steps: [{ kind: "keys", data: "y" }] });
    expect(planAnswer(approval, { type: "allow" }, "gemini")).toEqual({ ok: true, steps: [{ kind: "keys", data: "\r" }] });
    for (const d of ["claude", "codex", "gemini", "copilot", "opencode"]) expect(approvalKeysFor(d).deny).toBe("\x1b");
  });

  it("denies with a reason by rejecting, then typing the reason", () => {
    expect(planAnswer(approval, { type: "deny", reason: "use pnpm" }, "claude")).toEqual({
      ok: true,
      steps: [{ kind: "keys", data: "\x1b" }, { kind: "wait", ms: DIALOG_CLOSE_DELAY_MS }, { kind: "type", text: "use pnpm" }],
    });
    expect(planAnswer(approval, { type: "deny" }, "claude")).toEqual({ ok: true, steps: [{ kind: "keys", data: "\x1b" }] });
    expect(planAnswer(approval, { type: "text", text: "no, run lint" }, "claude").ok).toBe(true);
  });

  it("refuses an option on an approval", () => {
    expect(planAnswer(approval, { type: "option", option: "Yes" }, "claude")).toEqual({ ok: false, error: "not_supported" });
  });

  it("picks an offered option by its digit", () => {
    expect(planAnswer(choice, { type: "option", option: "SQLite" }, "claude")).toEqual({ ok: true, steps: [{ kind: "keys", data: "2" }] });
    expect(planAnswer(choice, { type: "option", option: "Mongo" }, "claude")).toEqual({ ok: false, error: "unknown_option" });
    expect(planAnswer(choice, { type: "allow" }, "claude")).toEqual({ ok: false, error: "not_supported" });
    expect(planAnswer(choice, { type: "text", text: "MySQL" }, "claude")).toMatchObject({ ok: true, steps: [{ kind: "keys", data: "\x1b" }, { kind: "wait" }, { kind: "type", text: "MySQL" }] });
  });

  it("types free text at the prompt", () => {
    expect(planAnswer(prompt, { type: "text", text: "yes, push" }, "codex")).toEqual({ ok: true, steps: [{ kind: "type", text: "yes, push" }] });
    expect(planAnswer(prompt, { type: "allow" }, "codex")).toEqual({ ok: false, error: "not_supported" });
  });

  it("navigates with arrows past the ninth option", () => {
    expect(selectOptionKeys(0)).toBe("1");
    expect(selectOptionKeys(9)).toBe(`${"\x1b[B".repeat(9)}\r`);
  });
});

describe("typeAfterDialog", () => {
  it("waits for the dialog to close, then types the text", () => {
    expect(typeAfterDialog("do this")).toEqual([
      { kind: "wait", ms: DIALOG_CLOSE_DELAY_MS },
      { kind: "type", text: "do this" },
    ]);
  });

  it("is empty without text", () => {
    expect(typeAfterDialog(null)).toEqual([]);
    expect(typeAfterDialog("")).toEqual([]);
  });
});
