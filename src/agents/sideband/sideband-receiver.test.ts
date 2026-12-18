import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { EVENTS_SAFETY_POLL_MS, OWNER_PID_FILE, SidebandReceiver } from "./sideband-receiver.js";

describe("SidebandReceiver owner claim", () => {
  it("starts with no owner.pid and forgets a previous claim on resetOwner", async () => {
    const rx = new SidebandReceiver("t-1");
    await rx.start();
    const dir = rx.sidebandDir ?? "";
    try {
      expect(fs.existsSync(path.join(dir, OWNER_PID_FILE))).toBe(false);
      fs.writeFileSync(path.join(dir, OWNER_PID_FILE), "123\n");
      await rx.resetOwner();
      expect(fs.existsSync(path.join(dir, OWNER_PID_FILE))).toBe(false);
      await rx.resetOwner();
    } finally {
      await rx.stop();
    }
  });
});

describe("SidebandReceiver hook events", () => {
  it("delivers events appended right after start, in order, once each", async () => {
    const rx = new SidebandReceiver("t-2");
    await rx.start();
    const dir = rx.sidebandDir ?? "";
    const hooks: string[] = [];
    rx.on("hook", (e: { hook: string }) => hooks.push(e.hook));
    try {
      // Written before the watch has settled: the safety poll must still pick them up.
      const eventsPath = path.join(dir, "events.jsonl");
      ["SessionStart", "UserPromptSubmit", "PreToolUse", "Stop"].forEach((hook) =>
        fs.appendFileSync(eventsPath, `${JSON.stringify({ hook, session_id: "c-1" })}\n`),
      );
      await vi.waitFor(() => expect(hooks).toHaveLength(4), { timeout: EVENTS_SAFETY_POLL_MS * 4 });
      expect(hooks).toEqual(["SessionStart", "UserPromptSubmit", "PreToolUse", "Stop"]);
    } finally {
      await rx.stop();
    }
  });
});
