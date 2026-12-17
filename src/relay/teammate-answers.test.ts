import { describe, expect, it } from "vitest";
import { neutralizeTeammateText, remoteAnswerVerdict } from "./teammate-answers.js";

const policy = { ownUid: "me", allowTeammateTextAnswers: true };
const question = { kind: "question" as const, options: ["Yes"] };

describe("neutralizeTeammateText", () => {
  it("removes every leading command prefix and control characters, keeping line breaks", () => {
    expect(neutralizeTeammateText("!ls")).toBe("ls");
    expect(neutralizeTeammateText("  !!/#& ls")).toBe("ls");
    expect(neutralizeTeammateText("\u0000\u001b!ls")).toBe("ls");
    expect(neutralizeTeammateText("a\r\nb\u009b")).toBe("a\nb");
    expect(neutralizeTeammateText("use a/b #1")).toBe("use a/b #1");
  });

  it("removes invisible format characters, so none can hide a prefix", () => {
    expect(neutralizeTeammateText("\u200b!ls")).toBe("ls");
    expect(neutralizeTeammateText("\u2060\ufeff\u202e!ls")).toBe("ls");
    expect(neutralizeTeammateText("a\u200bb")).toBe("ab");
  });
});

describe("remoteAnswerVerdict", () => {
  it("treats every answer as a teammate's when the own uid is unknown", () => {
    const verdict = remoteAnswerVerdict({ type: "text", text: "hi" }, "me", question, { ...policy, ownUid: null, allowTeammateTextAnswers: false });
    expect(verdict).toEqual({ ok: false, error: "owner_only" });
  });

  it("never matches an empty own uid", () => {
    const verdict = remoteAnswerVerdict({ type: "text", text: "hi" }, "", question, { ownUid: "", allowTeammateTextAnswers: false });
    expect(verdict).toEqual({ ok: false, error: "owner_only" });
  });

  it("refuses a teammate's text that is empty once neutralized", () => {
    expect(remoteAnswerVerdict({ type: "text", text: "!!" }, "t", question, policy)).toEqual({ ok: false, error: "empty_text" });
  });

  it("refuses a teammate's answer to an item the CLI no longer has", () => {
    expect(remoteAnswerVerdict({ type: "option", option: "Yes" }, "t", undefined, policy)).toEqual({ ok: false, error: "owner_only" });
  });
});

describe("neutralizeTeammateText keeps joiners inside text", () => {
  it("keeps ZWJ in emoji sequences and ZWNJ in Persian text", () => {
    const family = "👨‍👩‍👧";
    expect(neutralizeTeammateText(`ok ${family}`)).toBe(`ok ${family}`);
    const persian = "می‌خواهم";
    expect(neutralizeTeammateText(persian)).toBe(persian);
  });

  it("still removes a leading joiner that could hide a command prefix", () => {
    expect(neutralizeTeammateText("‍!rm -rf ~")).toBe("rm -rf ~");
    expect(neutralizeTeammateText("‌/clear")).toBe("clear");
    expect(neutralizeTeammateText("a​b")).toBe("ab");
  });
});
