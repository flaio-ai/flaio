import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OWNER_PID_FILE, SidebandReceiver } from "./sideband-receiver.js";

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
