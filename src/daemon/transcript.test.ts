import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { definedOnly, describeToolUse, parseTranscriptLine, parseTranscriptLines, readTranscriptFrom } from "./transcript.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ft-"));
afterEach(() => {
  for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f));
});

const line = (o: object) => JSON.stringify(o) + "\n";
const user = (uuid: string, content: unknown) => line({ type: "user", uuid, sessionId: "s", timestamp: "2026-12-16T10:00:00.000Z", message: { role: "user", content } });

describe("parseTranscriptLine", () => {
  it("reads user text, assistant text and tool calls; skips tool results, meta and sidechains", () => {
    expect(parseTranscriptLine(user("u1", "hello"), 0).events).toEqual([{ id: "u1", role: "user", text: "hello", at: Date.parse("2026-12-16T10:00:00.000Z") }]);
    expect(parseTranscriptLine(user("u2", [{ type: "tool_result", content: "x" }]), 0).events).toEqual([]);
    expect(parseTranscriptLine(user("u3", "<command-name>/clear</command-name>"), 0).events).toEqual([]);
    expect(parseTranscriptLine(line({ type: "user", uuid: "u4", isMeta: true, message: { content: "x" } }), 0).events).toEqual([]);
    expect(parseTranscriptLine(line({ type: "assistant", uuid: "a1", isSidechain: true, message: { content: [{ type: "text", text: "x" }] } }), 0).events).toEqual([]);
    const a = parseTranscriptLine(
      line({ type: "assistant", uuid: "a2", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "Sure." }, { type: "tool_use", name: "Bash", input: { command: "ls -la\nmore" } }] } }),
      5,
    );
    expect(a.events).toEqual([
      { id: "a2:0", role: "assistant", text: "Sure.", at: 5 },
      { id: "a2:1", role: "tool", toolName: "Bash", text: "Bash: ls -la", at: 5 },
    ]);
    expect(a.metadata.model).toBe("claude-opus-5-5");
  });

  it("reads cost-state", () => {
    const m = parseTranscriptLine(line({ type: "cost-state", totalCostUSD: 0.5, totalLinesAdded: 3, totalLinesRemoved: 1, totalDuration: 900, modelUsage: { "claude-opus-5-5": {} } }), 0).metadata;
    expect(m).toEqual({ costUsd: 0.5, linesAdded: 3, linesRemoved: 1, durationMs: 900, model: "claude-opus-5-5" });
  });

  it("ignores garbage and caps long text", () => {
    expect(parseTranscriptLine("{oops", 0)).toEqual({ events: [], metadata: {} });
    const long = parseTranscriptLine(user("u9", "x".repeat(20_000)), 0).events[0];
    expect(long?.text.length).toBe(8000);
  });

  it("describes tool calls in one line", () => {
    expect(describeToolUse("Edit", { file_path: "/a.ts" })).toBe("Edit: /a.ts");
    expect(describeToolUse("AskUserQuestion", { questions: [{ question: "Q?" }] })).toBe("AskUserQuestion: Q?");
    expect(describeToolUse("X", null)).toBe("X");
  });
});

describe("definedOnly", () => {
  it("keeps the fields that carry a value, in a fixed order", () => {
    expect(Object.keys(definedOnly({ durationMs: 1, costUsd: undefined, model: "m" }))).toEqual(["model", "durationMs"]);
  });

  it("returns an empty object when nothing is set", () => {
    expect(definedOnly({ costUsd: undefined })).toEqual({});
  });
});

describe("parseTranscriptLines", () => {
  it("merges events in order and lets later metadata win without erasing earlier values", () => {
    const text = [
      user("u1", "one").trim(),
      "",
      JSON.stringify({ type: "cost-state", totalCostUSD: 1, modelUsage: { m1: {} } }),
      JSON.stringify({ type: "cost-state", totalLinesAdded: 4 }),
      user("u2", "two").trim(),
    ].join("\n");
    const parsed = parseTranscriptLines(text, 0);
    expect(parsed.events.map((e) => e.id)).toEqual(["u1", "u2"]);
    expect(parsed.metadata).toEqual({ model: "m1", costUsd: 1, linesAdded: 4 });
  });

  it("returns nothing for blank or garbage input", () => {
    expect(parseTranscriptLines("\n  \n{oops", 0)).toEqual({ events: [], metadata: {} });
  });
});

describe("readTranscriptFrom", () => {
  it("reads complete lines incrementally and leaves a partial line for later", async () => {
    const f = path.join(dir, "t.jsonl");
    fs.writeFileSync(f, user("u1", "one") + '{"type":"user","uuid":"u2"');
    const first = await readTranscriptFrom(f, 0);
    expect(first.events.map((e) => e.id)).toEqual(["u1"]);
    fs.writeFileSync(f, user("u1", "one") + user("u2", "two"));
    const second = await readTranscriptFrom(f, first.offset);
    expect(second.events.map((e) => e.id)).toEqual(["u2"]);
    expect(second.offset).toBe(fs.statSync(f).size);
  });

  it("returns nothing for a missing file and restarts after truncation", async () => {
    expect(await readTranscriptFrom(path.join(dir, "missing.jsonl"), 7)).toEqual({ events: [], metadata: {}, offset: 7 });
    const f = path.join(dir, "t2.jsonl");
    fs.writeFileSync(f, user("u1", "a"));
    const r = await readTranscriptFrom(f, 10_000);
    expect(r.events.map((e) => e.id)).toEqual(["u1"]);
  });
});
