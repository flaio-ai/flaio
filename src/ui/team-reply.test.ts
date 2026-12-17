import { describe, expect, it } from "vitest";
import { LIVE_SESSION_LIMITS } from "../contracts/live-sessions.js";
import type { NeedsYouItem } from "../relay/team/needs-you.js";
import { LIST_MODE, replyKey, type ReplyMode } from "./team-reply.js";

const noKey = { escape: false, return: false, backspace: false, delete: false, ctrl: false, meta: false };
const reply = (text: string): ReplyMode => ({ kind: "reply", item: { key: "k" } as NeedsYouItem, text });

describe("replyKey", () => {
  it("types input with line breaks as spaces, deletes with backspace, and sends the trimmed text on Enter", () => {
    expect(replyKey(reply("hi"), "a\nb", noKey).next).toEqual(reply("hia b"));
    expect(replyKey(reply("hi"), "", { ...noKey, backspace: true }).next).toEqual(reply("h"));
    expect(replyKey(reply("  ok "), "", { ...noKey, return: true })).toEqual({ next: LIST_MODE, send: "ok" });
  });

  it("cancels on Esc and sends nothing for a blank reply", () => {
    expect(replyKey(reply("draft"), "", { ...noKey, escape: true })).toEqual({ next: LIST_MODE, send: null });
    expect(replyKey(reply("   "), "", { ...noKey, return: true })).toEqual({ next: LIST_MODE, send: null });
  });

  it("keeps the same reply for control keys and for input past the text limit", () => {
    const current = reply("x".repeat(LIVE_SESSION_LIMITS.text));
    expect(replyKey(current, "y", noKey).next).toBe(current);
    expect(replyKey(current, "y", { ...noKey, ctrl: true }).next).toBe(current);
    expect(replyKey(current, "", noKey).next).toBe(current);
  });
});
