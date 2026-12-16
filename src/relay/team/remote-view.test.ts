import { afterEach, describe, expect, it } from "vitest";
import { capTranscript, REMOTE_CHUNK_MAX, RemoteScreen, TranscriptLog, transcriptBytes, upsertEvents } from "./remote-view.js";

const screens: RemoteScreen[] = [];
afterEach(() => {
  for (const s of screens.splice(0)) s.dispose();
});

function text(screen: RemoteScreen): string {
  return screen.getContent().map((line) => line.map((s) => s.text).join("")).join("\n");
}

describe("RemoteScreen", () => {
  it("renders a teammate's output", async () => {
    const screen = new RemoteScreen(40, 5);
    screens.push(screen);
    expect(screen.write("hello \x1b[32mworld\x1b[0m\r\n")).toBe(true);
    await new Promise((r) => setTimeout(r, 150));
    expect(text(screen)).toContain("hello world");
  });

  it("drops an oversized chunk instead of buffering it", () => {
    const screen = new RemoteScreen(40, 5);
    screens.push(screen);
    expect(screen.write("x".repeat(REMOTE_CHUNK_MAX + 1))).toBe(false);
    expect(screen.dropped).toBe(1);
  });

  it("keeps a short scrollback", async () => {
    const screen = new RemoteScreen(20, 3, { scrollback: 10 });
    screens.push(screen);
    for (let i = 0; i < 500; i++) screen.write(`line ${i}\r\n`);
    await new Promise((r) => setTimeout(r, 150));
    expect(text(screen)).toContain("line 499");
  });

  it("counts chunks dropped outside the screen", () => {
    const screen = new RemoteScreen(20, 3);
    screens.push(screen);
    expect(screen.countDropped()).toBe(1);
    expect(screen.countDropped()).toBe(2);
    expect(screen.dropped).toBe(2);
  });

  it("refuses writes after dispose", () => {
    const screen = new RemoteScreen(20, 3);
    screen.dispose();
    expect(screen.write("x")).toBe(false);
  });
});

describe("TranscriptLog", () => {
  const ev = (id: string, at: number, text = "hi") => ({ id, role: "assistant" as const, text, at });

  it("upserts by id and keeps time order", () => {
    const log = new TranscriptLog();
    log.add([ev("b", 2), ev("a", 1)]);
    log.add([ev("a", 1, "edited")]);
    expect(log.list().map((e) => `${e.id}:${e.text}`)).toEqual(["a:edited", "b:hi"]);
  });

  it("drops the oldest past the event and byte caps", () => {
    const log = new TranscriptLog(3, 1000);
    log.add([ev("1", 1), ev("2", 2), ev("3", 3), ev("4", 4)]);
    expect(log.list().map((e) => e.id)).toEqual(["2", "3", "4"]);
    log.add([ev("big", 5, "x".repeat(900)), ev("big2", 6, "y".repeat(900))]);
    expect(log.byteSize).toBeLessThanOrEqual(1000);
    expect(log.list().at(-1)?.id).toBe("big2");
  });
});

describe("transcript helpers", () => {
  const ev = (id: string, at: number, text = "hi") => ({ id, role: "assistant" as const, text, at });

  it("upserts a batch by id without changing the input", () => {
    const events = [ev("a", 1)];
    const next = upsertEvents(events, [ev("b", 2), ev("a", 1, "new"), ev("b", 2, "again")]);
    expect(next.map((e) => `${e.id}:${e.text}`)).toEqual(["a:new", "b:again"]);
    expect(events[0]?.text).toBe("hi");
  });

  it("returns the events unchanged for an empty batch", () => {
    expect(upsertEvents([ev("a", 1)], [])).toEqual([ev("a", 1)]);
  });

  it("sums text bytes, zero for no events", () => {
    expect(transcriptBytes([ev("a", 1, "abc"), ev("b", 2, "de")])).toBe(5);
    expect(transcriptBytes([])).toBe(0);
  });

  it("sorts by time and drops the oldest past the caps, keeping the newest even when it is too big", () => {
    expect(capTranscript([ev("2", 2), ev("1", 1), ev("3", 3)], 2, 1000).map((e) => e.id)).toEqual(["2", "3"]);
    expect(capTranscript([ev("1", 1, "x".repeat(10)), ev("2", 2, "y".repeat(10))], 5, 5).map((e) => e.id)).toEqual(["2"]);
    expect(capTranscript([], 2, 10)).toEqual([]);
  });
});

describe("TranscriptLog listeners", () => {
  it("notifies listeners until they unsubscribe", () => {
    const log = new TranscriptLog();
    const seen: number[] = [];
    const off = log.onChange((events) => seen.push(events.length));
    log.add([{ id: "a", role: "assistant", text: "hi", at: 1 }]);
    off();
    log.add([{ id: "b", role: "assistant", text: "hi", at: 2 }]);
    expect(seen).toEqual([1]);
  });
});
